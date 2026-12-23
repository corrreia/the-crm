// The the-crm gatekeeper's main module: the HTTP entrypoint (connect form and OAuth callback), the
// vendor and per-account entrypoints, the account Durable Object holding the OAuth grant, and the
// observer verifier. The per-binding gatekeeper and its session live in gatekeeper.ts, re-exported
// here so wrangler finds every class on the main module.
//
// the-crm is self-hosted, one deployment per business, so there is no app to register in advance: the
// person pastes their CRM's address, and this registers itself there as a public OAuth client (RFC
// 7591) and runs the authorization code flow with PKCE as that person. It registers afresh for every
// connect, since the CRM forgets a client nobody approved after a day, and one it forgot fails on
// its own page where this never hears of it.
//
// Access tokens live an hour and are refreshed ahead of expiry; a refresh replaces both tokens, and
// using an old refresh token again ends the connection. The grant lives in the kit's
// `CredentialCoordinator`, in this Durable Object's storage, which Cloudflare encrypts at rest; the
// refresh token never leaves the account object. The CRM tells a connection nothing of whose it is,
// so a connection is pinned to its CRM, not to a person: a reconnect must be to the same CRM.

import { DurableObject, RpcStub, WorkerEntrypoint } from "cloudflare:workers";
import { skipRpcValidation, validateRpc } from "capnweb-validate";
import type {
  AccountDescription,
  ConnectHandoff,
  Gatekeeper,
  GatekeeperConnectCallback,
  GatekeeperConnectOptions,
  GatekeeperUser,
  GatekeeperUserVerifier,
  GatekeeperVendor as GatekeeperVendorIface,
  ResourceConfiguratorFrame,
  SupportedResource,
  VendorDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import { resourceTypeUrlPattern, workerVersionTag } from "@gadgets/workshop-shared/gatekeeper";
import { KvTtlCache } from "@gadgets/gatekeeper-kit/cache";
import {
  PAGE_STYLE, connectHandoffPageHtml, errorPageHtml, escapeHtml, htmlResponse, INVALID_LINK_HTML,
} from "@gadgets/gatekeeper-kit/connect-pages";
import { NONCE_KEY, advanceToOAuth, claimOAuth, putInitiation, type StoredNonce } from "@gadgets/gatekeeper-kit/connect-handshake";
import { CONNECT_TIMEOUT_MS, NONCE_BYTES, generateNonce, isLiveNonce } from "@gadgets/gatekeeper-kit/connect-nonce";
import {
  CredentialCoordinator,
  CredentialSource,
  CredentialsExpiredError,
  isConnectionSuperseded,
  isCredentialsExpired,
  type CredentialsWithIdentity,
  type RejectionVerdict,
} from "@gadgets/gatekeeper-kit/credentials";
import { notifyCredentialsExpiredOnce } from "@gadgets/gatekeeper-kit/credential-expiry";
import { commitStagedCredentials, discardStagedCredentials, stageCredentials } from "@gadgets/gatekeeper-kit/credential-stage";
import {
  OAuthClient, createPkce, mergeOAuthTokens, oauthRefresh, type OAuthTokens,
} from "@gadgets/gatekeeper-kit/oauth-client";
import { readTextCapped } from "@gadgets/gatekeeper-kit/response-body";
import { createLogger } from "@gadgets/observability/logger";
import { CollectionConfiguratorUI, WorkspaceConfiguratorUI } from "./configurators";
import { RECONNECT_MESSAGE, accountStub, type CrmVerifierApi, type PublicGrant } from "./credentials";
import { CrmApi, accessMessage, isAccessRedirect, isAuthError, isDenial } from "./crm-api";
import {
  ALL_RESOURCES, COLLECTION_RESOURCE, SCOPES, SiteUrlError, VENDOR_ID, WORKSPACE_RESOURCE, fixedEndpoints, parseResourceUrl,
  parseSiteOrigin, parseSubresource, type Endpoints,
} from "./workspace";
import CRM_LOGO_SVG from "./the-crm-logo.svg";
import COLLECTION_CONFIGURATOR_HTML from "./generated/collection-configurator-ui.txt";
import WORKSPACE_CONFIGURATOR_HTML from "./generated/workspace-configurator-ui.txt";
import TYPES_CODE from "./types.txt";

export { CrmGatekeeperImpl, TheCrmImpl } from "./gatekeeper";
export { ALL_RESOURCES, COLLECTION_RESOURCE, WORKSPACE_RESOURCE } from "./workspace";

const logger = createLogger<{ vendorId: string; error: unknown }>({ component: "gatekeeper.thecrm", vendorId: VENDOR_ID });

// The `.svg` import is the file's source text, not a URL: AvatarImage.url goes straight into an <img>.
const LOGO_URL = `data:image/svg+xml,${encodeURIComponent(CRM_LOGO_SVG)}`;

export type Env = Cloudflare.Env & { BASE_URL?: string };

/** the-crm's documented access-token lifetime, for a response that omits `expires_in`. */
const ACCESS_TOKEN_SECONDS = 3600;
/** Refreshed this long before expiry, so a request never carries a token about to lapse. */
const REFRESH_SKEW_MS = 5 * 60 * 1000;

/**
 * How long an observer-access answer is reused, by whether it allowed. A person disabled in the CRM
 * is noticed once the allowance expires; a denial is kept only briefly so a fix is noticed soon.
 */
const ACCESS_ALLOWED_TTL_MS = 15 * 60_000;
const ACCESS_DENIED_TTL_MS = 15_000;
const accessTtl = (allowed: boolean): number => allowed ? ACCESS_ALLOWED_TTL_MS : ACCESS_DENIED_TTL_MS;

export function getBaseUrl(env: Env): string {
  return (env.BASE_URL || "http://localhost:8787/gatekeeper/thecrm").replace(/\/+$/, "");
}

function getBasePath(env: Env): string {
  const path = new URL(getBaseUrl(env)).pathname.replace(/\/+$/, "");
  return path === "/" ? "" : path;
}

export function getRedirectUri(env: Env): string {
  return `${getBaseUrl(env)}/oauth`;
}

/** The stored grant, with what a refresh and a revoke need. Never sent across the account boundary. */
type Grant = {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  scopes: string[];
  origin: string;
  clientId: string;
  tokenEndpoint: string;
  revocationEndpoint: string;
};

/** What a connect attempt carries from the authorize redirect to the callback. */
type ConnectAttempt = {
  codeVerifier: string;
  redirectUri: string;
  startedUnder: string;
  origin: string;
  clientId: string;
  endpoints: Endpoints;
  firstConnect?: true;
};

type ReconnectStage = { grant: Grant; startedUnder: string };

type CallbackResult = { handoff: ConnectHandoff } | { refused: { title: string; detail: string } };

function oauthClient(grant: Pick<Grant, "clientId" | "tokenEndpoint">, extra: { authorizationEndpoint?: string } = {}): OAuthClient {
  return new OAuthClient({
    label: "the-crm",
    client: { method: "none", id: grant.clientId },
    tokenEndpoint: grant.tokenEndpoint,
    ...extra,
    defaultExpiresIn: ACCESS_TOKEN_SECONDS,
  });
}

function toGrant(tokens: OAuthTokens, attempt: ConnectAttempt): Grant {
  return {
    accessToken: tokens.accessToken,
    ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
    ...(tokens.expiresAt !== undefined ? { expiresAt: tokens.expiresAt } : {}),
    // A CRM always says what the person picked; were it not to, nothing beyond writing is assumed.
    scopes: tokens.scopes ?? ["write"],
    origin: attempt.origin,
    clientId: attempt.clientId,
    tokenEndpoint: attempt.endpoints.tokenEndpoint,
    revocationEndpoint: attempt.endpoints.revocationEndpoint,
  };
}

function accountFor(ctx: ExecutionContext, doId: string): DurableObjectStub<UserAccount> | null {
  try {
    return accountStub(ctx.exports, doId);
  } catch {
    return null;
  }
}

function accountOf(ctx: ExecutionContext<{ userObjectId: string }>): DurableObjectStub<UserAccount> {
  return accountStub(ctx.exports, ctx.props.userObjectId);
}

// ---------------------------------------------------------------------------
// Connect form

function connectFormHtml(options: { actionUrl: string; site?: string; error?: string }): string {
  const fixed = options.site !== undefined;
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect the-crm</title><style>${PAGE_STYLE}</style></head>
<body>
  <h1>Connect a CRM</h1>
  ${options.error ? `<p role="alert" style="background:#fee2e2;border:1px solid #fca5a5;padding:.75rem 1rem;border-radius:.5rem;color:#991b1b;">${escapeHtml(options.error)}</p>` : ""}
  <p>${fixed ? "Sign in to this CRM again to reconnect it." : "Enter the address of your the-crm. You will sign in to it with your own account and choose whether Cloudflare OS may only read, or also write. Changes wait for approval in Cloudflare OS."}</p>
  <form method="POST" action="${escapeHtml(options.actionUrl)}">
    <label for="site" style="display:block;font-weight:600;margin-top:1.25rem;">CRM address</label>
    <input id="site" name="site" type="url" required placeholder="https://crm.example.com"
      value="${escapeHtml(options.site ?? "")}" ${fixed ? "readonly" : ""}
      style="width:100%;padding:.6rem;border:1px solid #cbd5e1;border-radius:.4rem;box-sizing:border-box;">
    <button type="submit" style="margin-top:1.5rem;padding:.7rem 1.4rem;border-radius:.4rem;border:0;background:var(--contrast);color:var(--on-contrast);font-size:1rem;cursor:pointer;">Continue to sign in</button>
  </form>
</body></html>`;
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const basePath = getBasePath(env);
    if (!url.pathname.startsWith(`${basePath}/`) && url.pathname !== basePath) {
      return new Response("Not Found", { status: 404 });
    }
    const relPath = url.pathname.slice(basePath.length);
    const path = relPath.slice(1).split("/");

    if (path.length === 2 && path[0].length === 64 && path[1].length === NONCE_BYTES * 2) {
      const stub = accountFor(ctx, path[0]);
      if (!stub) return htmlResponse(INVALID_LINK_HTML);
      if (req.method === "GET") {
        const peeked = await stub.peekInitiation(path[1]);
        if (!peeked) return htmlResponse(INVALID_LINK_HTML);
        return htmlResponse(connectFormHtml({ actionUrl: url.href, ...(peeked.site ? { site: peeked.site } : {}) }));
      }
      if (req.method === "POST") {
        let site: string;
        try {
          site = String((await req.formData()).get("site") ?? "");
        } catch {
          return new Response("Invalid form submission.", { status: 400 });
        }
        const begun = await stub.beginOAuthFlow(path[1], site, getRedirectUri(env));
        if (begun === null) return htmlResponse(INVALID_LINK_HTML);
        if ("error" in begun) {
          return htmlResponse(connectFormHtml({ actionUrl: url.href, error: begun.error,
            ...(begun.site ? { site: begun.site } : {}) }), 400);
        }
        return new Response(null, { status: 303, headers: { Location: begun.authorizeUrl } });
      }
      return new Response("Method Not Allowed", { status: 405 });
    }

    if (relPath === "/oauth" && req.method === "GET") {
      const state = url.searchParams.get("state") ?? "";
      const match = /^([0-9a-f]{64})\.([0-9a-f]{64})$/.exec(state);
      const stub = match ? accountFor(ctx, match[1]) : null;
      if (!match || !stub) return new Response("Error: malformed state", { status: 400 });
      const oauthNonce = match[2];
      if (url.searchParams.get("error")) {
        if (!await stub.consumeOAuthNonce(oauthNonce)) return htmlResponse(INVALID_LINK_HTML);
        return htmlResponse(errorPageHtml("Access to the CRM was not granted",
          "Start the connection again from Cloudflare OS."), 400);
      }
      const code = url.searchParams.get("code");
      if (!code) return new Response("Error: no 'code' provided", { status: 400 });
      const result = await stub.acceptAuthCode(code, oauthNonce);
      if (result === null) return htmlResponse(INVALID_LINK_HTML);
      if ("refused" in result) return htmlResponse(errorPageHtml(result.refused.title, result.refused.detail), 409);
      return htmlResponse(connectHandoffPageHtml(result.handoff));
    }

    return new Response("Not Found", { status: 404 });
  },
};

// ---------------------------------------------------------------------------
// Vendor

@validateRpc()
export class GatekeeperVendor extends WorkerEntrypoint<Env> implements GatekeeperVendorIface {
  async describe(): Promise<VendorDescription> {
    return {
      displayName: "the-crm",
      url: "https://github.com/corrreia/the-crm",
      logo: { url: LOGO_URL },
      color: "#eaf1ff",
      tagline: "Look up and update your customers",
      description:
        "Connect your the-crm with your own account so Cloudflare OS can look up customers and their contacts, " +
        "contracts, subscriptions, invoices and notes, and create, edit or trash them once you approve. " +
        "If you allow it, it can also change the CRM's collections, fields and settings, with your approval. " +
        "It can also use the tools of the plugins your CRM has; those that change something wait for your approval. " +
        "Requests go from this Cloudflare OS deployment straight to your CRM; what is read is seen by the " +
        "gadgets and chats you use it in.",
    };
  }

  async versionTag(): Promise<string | undefined> {
    return workerVersionTag(this.env);
  }

  async connectAccount(callback: Fetcher<GatekeeperConnectCallback>,
                       _options?: GatekeeperConnectOptions): Promise<{ url: string }> {
    // Both resource types need the same scope, so the options narrow nothing.
    const userObjectId = this.ctx.exports.UserAccount.newUniqueId();
    const initiationNonce = generateNonce();
    await this.ctx.exports.UserAccount.get(userObjectId).setCallback(callback, initiationNonce);
    return { url: `${getBaseUrl(this.env)}/${userObjectId.toString()}/${initiationNonce}` };
  }

  async getSupportedResources(): Promise<SupportedResource[]> {
    return ALL_RESOURCES;
  }

  async getTypeScriptTypes(): Promise<string> {
    return TYPES_CODE;
  }
}

/**
 * Registers this deployment with the CRM at `origin` as a public OAuth client.
 * @throws SiteUrlError, fit to show the user, when the CRM refuses or is not one.
 */
async function registerClient(registrationEndpoint: string, origin: string, redirectUri: string): Promise<string> {
  let response: Response;
  try {
    response = await fetch(registrationEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        client_name: "Cloudflare OS",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw new SiteUrlError(`Could not reach ${origin}. Check the address and that the CRM is up.`, { cause: error });
  }
  if (isAccessRedirect(response)) {
    await response.body?.cancel().catch(() => undefined);
    throw new SiteUrlError(accessMessage(origin));
  }
  let body: { client_id?: unknown; error_description?: unknown } = {};
  try {
    body = JSON.parse(await readTextCapped(response, 64 * 1024)) ?? {};
  } catch { /* reported below */ }
  if (!response.ok || typeof body.client_id !== "string" || !body.client_id) {
    const detail = typeof body.error_description === "string" ? `: ${body.error_description.slice(0, 200)}` : "";
    throw new SiteUrlError(`${origin} refused to register Cloudflare OS (HTTP ${response.status}${detail}). ` +
      "Check that it is a the-crm, and try again in a minute.");
  }
  return body.client_id;
}

// ---------------------------------------------------------------------------
// Account

/** Whether the CRM answers this person at all: a 403 or 404 is a definite no. */
async function probe(api: CrmApi): Promise<boolean> {
  try {
    await api.getSettings();
    return true;
  } catch (error) {
    if (isDenial(error)) return false;
    throw error;
  }
}

export class UserAccount extends DurableObject<Env> {
  readonly #creds = new CredentialCoordinator<Grant>(this.ctx.storage.kv, {
    expiresAt: grant => grant.expiresAt,
    refreshSkewMs: REFRESH_SKEW_MS,
    vendorId: VENDOR_ID,
  });

  readonly #refresh = (grant: Grant): Promise<Grant> => oauthRefresh<Grant>(oauthClient(grant), {
    refreshToken: current => current.refreshToken,
    // Every refresh replaces the refresh token too; the merge takes the new one.
    merge: mergeOAuthTokens,
    expiredMessage: RECONNECT_MESSAGE,
  })(grant);

  readonly #notify = (): Promise<void> => notifyCredentialsExpiredOnce(this.ctx.storage.kv,
    this.ctx.storage.kv.get<Fetcher<GatekeeperConnectCallback>>("callback"), VENDOR_ID);

  readonly #source = new CredentialSource<PublicGrant>({
    account: () => this,
    isAuthError,
    expiredMessage: RECONNECT_MESSAGE,
    vendorId: VENDOR_ID,
  });

  // This account's answers about its own access, partitioned by the connection that learned them.
  readonly #access = new KvTtlCache(this.ctx.storage.kv,
    () => this.#creds.stored() ? this.#creds.connectionGeneration() : undefined, { name: "access" });

  async setCallback(callback: Fetcher<GatekeeperConnectCallback>, initiationNonce: string): Promise<void> {
    if (!this.#creds.stored()) await this.ctx.storage.setAlarm(Date.now() + CONNECT_TIMEOUT_MS);
    this.ctx.storage.kv.put("callback", callback);
    putInitiation<Pick<ConnectAttempt, "firstConnect">>(this.ctx.storage.kv, initiationNonce, Date.now(),
      { firstConnect: true });
  }

  async prepareReconnect(initiationNonce: string): Promise<void> {
    putInitiation(this.ctx.storage.kv, initiationNonce, Date.now());
  }

  /** Whether the connect link is live, and the CRM it is fixed to on a reconnect. */
  async peekInitiation(initiationNonce: string): Promise<{ site?: string } | null> {
    const stored = this.ctx.storage.kv.get<StoredNonce>(NONCE_KEY);
    if (stored?.stage !== "initiation" || !isLiveNonce(stored, initiationNonce, Date.now())) return null;
    const site = this.#creds.stored()?.origin;
    return site ? { site } : {};
  }

  /**
   * Starts the authorization for `siteUrl`: registers with the CRM, mints PKCE, and swaps the
   * link's nonce for the callback's. Null for a dead link; an error for an address this cannot
   * connect, with the link still live so the form can be resubmitted.
   */
  async beginOAuthFlow(initiationNonce: string, siteUrl: string, redirectUri: string):
      Promise<{ authorizeUrl: string } | { error: string; site?: string } | null> {
    if (!await this.peekInitiation(initiationNonce)) return null;
    const pinned = this.#creds.stored()?.origin;
    let origin: string;
    try {
      origin = parseSiteOrigin(siteUrl);
    } catch (error) {
      if (error instanceof SiteUrlError) return { error: error.message, ...(pinned ? { site: pinned } : {}) };
      throw error;
    }
    if (pinned && origin !== pinned) {
      return { error: `This connection is to ${pinned}. Connect ${origin} as a separate account.`, site: pinned };
    }
    const endpoints = fixedEndpoints(origin);
    let clientId: string;
    try {
      clientId = await registerClient(endpoints.registrationEndpoint, origin, redirectUri);
    } catch (error) {
      if (!(error instanceof SiteUrlError)) throw error;
      logger.warn("could not register with a CRM", { event: "thecrm.oauth.register.failed", error });
      return { error: error.message, ...(pinned ? { site: pinned } : {}) };
    }
    const pkce = await createPkce();
    const oauthNonce = advanceToOAuth<ConnectAttempt>(this.ctx.storage.kv, initiationNonce, Date.now(), {
      codeVerifier: pkce.codeVerifier, redirectUri, startedUnder: this.#creds.connectionGeneration(),
      origin, clientId, endpoints,
    });
    if (oauthNonce === null) return null;
    const authorize = oauthClient({ clientId, tokenEndpoint: endpoints.tokenEndpoint },
      { authorizationEndpoint: endpoints.authorizationEndpoint }).authorizationUrl({
      redirectUri, state: `${this.ctx.id.toString()}.${oauthNonce}`, scopes: [...SCOPES], codeChallenge: pkce.codeChallenge,
    });
    return { authorizeUrl: authorize.toString() };
  }

  /** Ends an attempt the person refused; returns whether `oauthNonce` named the live one. */
  async consumeOAuthNonce(oauthNonce: string): Promise<boolean> {
    return claimOAuth(this.ctx.storage.kv, oauthNonce, Date.now()) !== null;
  }

  /** Finishes the code exchange. Null when the callback's nonce doesn't match. */
  async acceptAuthCode(code: string, oauthNonce: string): Promise<CallbackResult | null> {
    const kv = this.ctx.storage.kv;
    const attempt = claimOAuth<ConnectAttempt>(kv, oauthNonce, Date.now());
    if (attempt === null) return null;
    const tokens = await oauthClient({ clientId: attempt.clientId, tokenEndpoint: attempt.endpoints.tokenEndpoint })
      .exchangeCode({ code, redirectUri: attempt.redirectUri, codeVerifier: attempt.codeVerifier });
    const grant = toGrant(tokens, attempt);

    const callback = kv.get<Fetcher<GatekeeperConnectCallback>>("callback");
    if (callback === undefined) {
      throw new Error("The CRM account was disconnected while it was being authorized. Connect it again.");
    }

    let handoff: ConnectHandoff;
    if (!attempt.firstConnect) {
      const pinned = this.#creds.stored()?.origin;
      if (pinned !== undefined && pinned !== grant.origin) {
        return { refused: { title: "That's a different CRM",
          detail: `This connection is to ${pinned}. Connect ${grant.origin} as a separate account.` } };
      }
      // The reconnect URL is a bearer capability, so the new grant is only staged until the
      // Workshop has confirmed the browser that finished the flow is the owner's.
      discardStagedCredentials<ReconnectStage>(kv);
      const stageId = stageCredentials<ReconnectStage>(kv, { grant, startedUnder: attempt.startedUnder }, Date.now());
      handoff = await callback.reconnectComplete(stageId);
    } else {
      try {
        this.#creds.connect(grant, { ifGeneration: attempt.startedUnder });
      } catch (error) {
        if (!isConnectionSuperseded(error)) throw error;
        throw new Error("The CRM account was disconnected while it was being authorized. Connect it again.",
          { cause: error });
      }
      try {
        handoff = await callback.complete(this.ctx.exports.GatekeeperUserImpl({ props: { userObjectId: this.ctx.id.toString() } }));
      } catch (error) {
        // A connection the Workshop never took leaves its grant with nobody: drop it.
        this.#creds.clear();
        throw error;
      }
    }
    await this.ctx.storage.deleteAlarm();
    return { handoff };
  }

  async commitReconnect(stageId: string): Promise<void> {
    const staged = commitStagedCredentials<ReconnectStage>(this.ctx.storage.kv, Date.now(), stageId);
    if (!staged) throw new Error("No reconnect is awaiting confirmation. Please try again.");
    try {
      this.#creds.connect(staged.grant, { ifGeneration: staged.startedUnder });
    } catch (error) {
      if (!isConnectionSuperseded(error)) throw error;
      throw new Error("This CRM account was reconnected again while this reconnect was finishing, " +
        "so this one was discarded.", { cause: error });
    }
  }

  /** The credential triple a facet's `CredentialSource` reads, refresh material projected out. */
  async getCredentials(): Promise<CredentialsWithIdentity<PublicGrant>> {
    let snapshot: CredentialsWithIdentity<Grant>;
    try {
      snapshot = await this.#creds.snapshot(this.#refresh, { notify: this.#notify });
    } catch (error) {
      if (isCredentialsExpired(error)) throw new CredentialsExpiredError(RECONNECT_MESSAGE, { cause: error });
      throw error;
    }
    const { creds: { accessToken, expiresAt, origin, scopes }, identity, generation } = snapshot;
    return { creds: { accessToken, origin, scopes, ...(expiresAt !== undefined ? { expiresAt } : {}) }, identity, generation };
  }

  async reportCredentialsRejected(identity: string): Promise<RejectionVerdict> {
    return await this.#creds.adjudicateRejection(identity, { refresh: this.#refresh, notify: this.#notify });
  }

  /** The CRM this account is connected to, and what it granted. */
  async getSite(): Promise<{ origin: string; scopes: string[] }> {
    const grant = this.#creds.stored();
    if (!grant) throw new CredentialsExpiredError(RECONNECT_MESSAGE);
    return { origin: grant.origin, scopes: grant.scopes };
  }

  /**
   * Whether this connection can read each subresource, in order: never one of another CRM, and
   * otherwise whether the CRM still answers this person, since every role there reads everything. An
   * allowed answer is reused for up to 15 minutes and a denial for 15 seconds, until the next
   * reconnect. Throws for an ID it can't parse, or when access can't be determined.
   */
  async checkSubresourceAccess(subresources: string[]): Promise<boolean[]> {
    const hosts = subresources.map(parseSubresource);
    const { creds } = await this.getCredentials();
    const { host } = new URL(creds.origin);
    if (!hosts.includes(host)) return hosts.map(() => false);
    const allowed = await this.#access.cached(host, accessTtl, () =>
      this.#source.run(current => probe(new CrmApi(current.origin, current.accessToken)), { replayable: true }));
    return hosts.map(named => named === host && allowed);
  }

  async alarm(): Promise<void> {
    // Drop the account if the connect flow never completed.
    if (!this.#creds.stored()) await this.ctx.storage.deleteAll();
  }

  /**
   * Disconnects, revoking the connection at the CRM, best effort, so it does not outlive this one
   * by its 90 days.
   */
  async revoke(): Promise<void> {
    const grant = this.#creds.stored();
    // Before any await, so no credential read or OAuth completion gets in.
    this.#creds.clear();
    if (grant?.refreshToken) {
      await new OAuthClient({
        label: "the-crm", client: { method: "none", id: grant.clientId }, tokenEndpoint: grant.tokenEndpoint,
        revocationEndpoint: grant.revocationEndpoint,
      }).revoke({ token: grant.refreshToken, tokenTypeHint: "refresh_token" }).catch((error: unknown) => {
        logger.warn("could not revoke a CRM connection", { event: "thecrm.oauth.revoke.failed", error });
      });
    }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }
}

// ---------------------------------------------------------------------------
// Account entrypoint

type UserProps = { userObjectId: string };

@validateRpc()
export class GatekeeperUserImpl extends WorkerEntrypoint<Env, UserProps> implements GatekeeperUser {
  async describe(): Promise<AccountDescription> {
    const { origin } = await accountOf(this.ctx).getSite();
    const host = new URL(origin).host;
    return { displayName: `the-crm (${host})`, uniqueName: host, avatar: { url: LOGO_URL } };
  }

  async getAuthenticatedEmail(): Promise<string | null> {
    return null;
  }

  async getSupportedResources(): Promise<SupportedResource[]> {
    return ALL_RESOURCES;
  }

  async getGatekeeperClassFor(url: string): Promise<{
    class: DurableObjectClass<Gatekeeper<any>>;
    resource: SupportedResource;
  }> {
    const parsed = parseResourceUrl(url);
    const { origin } = await accountOf(this.ctx).getSite();
    if (parsed.origin !== origin) {
      throw new Error(`That link is for ${parsed.origin}, but this connection is to ${origin}.`);
    }
    return {
      class: this.ctx.exports.CrmGatekeeperImpl({ props: { userObjectId: this.ctx.props.userObjectId, ...parsed } }),
      resource: parsed.collection === undefined ? WORKSPACE_RESOURCE : COLLECTION_RESOURCE,
    };
  }

  /**
   * The picker for a resource type, named by its id or its URL pattern. The workspace picker confirms
   * the connected CRM; the collection picker lists its collections.
   */
  async startResourceConfigurator(resourceType: string): Promise<ResourceConfiguratorFrame> {
    const pattern = resourceTypeUrlPattern(ALL_RESOURCES, resourceType);
    const { exports } = this.ctx;
    const { userObjectId } = this.ctx.props;
    if (pattern === WORKSPACE_RESOURCE.urlPattern) {
      return { iframeHtml: WORKSPACE_CONFIGURATOR_HTML, ui: new RpcStub(new WorkspaceConfiguratorUI(exports, userObjectId)) };
    }
    return { iframeHtml: COLLECTION_CONFIGURATOR_HTML, ui: new RpcStub(new CollectionConfiguratorUI(exports, userObjectId)) };
  }

  async revoke(): Promise<void> {
    await accountOf(this.ctx).revoke();
  }

  async reconnect(): Promise<{ url: string }> {
    const initiationNonce = generateNonce();
    await accountOf(this.ctx).prepareReconnect(initiationNonce);
    return { url: `${getBaseUrl(this.env)}/${this.ctx.props.userObjectId}/${initiationNonce}` };
  }

  async commitReconnect(stageId: string): Promise<void> {
    await accountOf(this.ctx).commitReconnect(stageId);
  }

  async ensureResources(_resourceTypeIds: string[]): Promise<{ url?: string }> {
    return {};
  }

  @skipRpcValidation()
  async getVerifier(): Promise<Fetcher<GatekeeperUserVerifier>> {
    return this.ctx.exports.CrmVerifier({ props: { userObjectId: this.ctx.props.userObjectId } });
  }
}

// ---------------------------------------------------------------------------
// Verifier: an observer may see what a binding read only if their own connection, to the same CRM,
// works (see UserAccount.checkSubresourceAccess). One with no CRM connection has no verifier from this
// vendor, and the Workshop denies them.

@validateRpc()
export class CrmVerifier extends WorkerEntrypoint<Env, UserProps> implements CrmVerifierApi {
  async checkSubresourceAccess(subresources: string[]): Promise<boolean[]> {
    return await accountOf(this.ctx).checkSubresourceAccess(subresources);
  }
}
