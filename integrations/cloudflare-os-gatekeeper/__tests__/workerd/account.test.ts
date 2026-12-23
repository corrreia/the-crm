// A connection: the connect form, registering with the CRM, the authorize request's PKCE, the code
// exchange, refreshing ahead of expiry, a refused refresh asking the user to reconnect, reconnecting
// only to the same CRM, and disconnecting with the connection revoked.

import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateNonce } from "@gadgets/gatekeeper-kit/connect-nonce";
import worker, { type Env, type UserAccount } from "../../src/the-crm";
import { FakeCrm, MEMBER, ORIGIN, accountStub, failure, hooks, seedAccount, unwrap } from "./fake-crm";

afterEach(() => {
  vi.unstubAllGlobals();
});

const BASE = "http://localhost:8787/gatekeeper/thecrm";

/** Runs `fn` on the account inside its Durable Object, as plain data: an RPC rejection would also report as unhandled. */
async function onAccount<T>(userObjectId: string, fn: (account: UserAccount) => Promise<T>): Promise<{ ok: T } | { error: string }> {
  return await runInDurableObject(accountStub(userObjectId), async instance => {
    try {
      return { ok: await fn(instance) };
    } catch (error) {
      return { error: (error as Error).message };
    }
  });
}

function ctx() {
  return { exports: { UserAccount: env.USER_ACCOUNT } } as unknown as ExecutionContext;
}

async function fetchWorker(url: string, init?: RequestInit): Promise<Response> {
  return await worker.fetch(new Request(url, init), env as Env, ctx());
}

function form(site: string): RequestInit {
  return { method: "POST", body: new URLSearchParams({ site }), headers: { "Content-Type": "application/x-www-form-urlencoded" } };
}

/** Submits the connect form for `site`, and returns the authorize redirect. */
async function submit(link: string, site = ORIGIN): Promise<Response> {
  return await fetchWorker(link, form(site));
}

/** A first connect, through the connect link, the CRM's consent page, and the callback. */
async function connect(crm: FakeCrm, scope = "write") {
  const { userObjectId, link } = await connectLink();
  return { userObjectId, link, callback: await authorize(crm, await submit(link), scope) };
}

async function connectLink() {
  const userObjectId = env.USER_ACCOUNT.newUniqueId().toString();
  const nonce = generateNonce();
  await hooks().installCallback(userObjectId, nonce);
  return { userObjectId, link: `${BASE}/${userObjectId}/${nonce}` };
}

/** Plays the CRM's consent page: mints a code for the person bound to the request's PKCE challenge. */
async function authorize(crm: FakeCrm, redirect: Response, scope = "write"): Promise<Response> {
  expect(redirect.status).toBe(303);
  const query = new URL(redirect.headers.get("Location")!).searchParams;
  crm.codes.set("code", { user: MEMBER, scope, codeChallenge: query.get("code_challenge")!,
    clientId: query.get("client_id")!, redirectUri: query.get("redirect_uri")! });
  return await fetchWorker(`${BASE}/oauth?code=code&state=${query.get("state")}&iss=${encodeURIComponent(ORIGIN)}`);
}

describe("connecting", () => {
  it("asks for the CRM, registers as a public client, and authorizes with PKCE", async () => {
    const crm = new FakeCrm().install();
    const { userObjectId, link } = await connectLink();
    expect(await (await fetchWorker(link)).text()).toContain('name="site"');

    const redirect = await submit(link, `${ORIGIN}/c/customers`);
    const location = new URL(redirect.headers.get("Location")!);
    expect(location.origin + location.pathname).toBe(`${ORIGIN}/oauth/authorize`);
    expect(Object.fromEntries(location.searchParams)).toMatchObject({
      response_type: "code", redirect_uri: `${BASE}/oauth`, code_challenge_method: "S256", scope: "write schema",
    });
    expect(crm.clients.get(location.searchParams.get("client_id")!)).toEqual({ redirectUris: [`${BASE}/oauth`] });

    expect(await (await authorize(crm, redirect)).text()).toContain("first-connect");
    expect(unwrap(await hooks().user(userObjectId, "describe"))).toMatchObject({ displayName: "the-crm (crm.example.com)", uniqueName: "crm.example.com" });
  });

  it("registers afresh each time, since the CRM forgets clients nobody approved", async () => {
    const crm = new FakeCrm().install();
    await connect(crm);
    crm.clients.clear();
    const { callback } = await connect(crm);
    expect(callback.status).toBe(200);
    expect(crm.matching("POST", "/api/oauth/register")).toHaveLength(2);
  });

  it("keeps the narrower access the person picked", async () => {
    const { userObjectId } = await connect(new FakeCrm().install(), "read");
    expect(await accountStub(userObjectId).getSite()).toEqual({ origin: ORIGIN, scopes: ["read"] });
  });

  it("says which paths to open when Cloudflare Access is in the way, leaving the link usable", async () => {
    const crm = new FakeCrm().install();
    const { link } = await connectLink();
    crm.behindAccess = true;
    const refused = await submit(link);
    expect(refused.status).toBe(400);
    expect(await refused.text()).toMatch(/behind Cloudflare Access.*\/api\/connect/);
    crm.behindAccess = false;
    expect((await submit(link)).status).toBe(303);
  });

  it("refuses http, private and loopback addresses", async () => {
    new FakeCrm().install();
    const { link } = await connectLink();
    for (const bad of ["http://crm.example.com", "https://localhost", "https://10.0.0.5", "https://[::1]", "https://intranet"]) {
      expect((await submit(link, bad)).status, bad).toBe(400);
    }
  });

  it("connects nothing when the person says no", async () => {
    new FakeCrm().install();
    const { userObjectId, link } = await connectLink();
    const state = new URL((await submit(link)).headers.get("Location")!).searchParams.get("state");
    expect((await fetchWorker(`${BASE}/oauth?error=access_denied&state=${state}`)).status).toBe(400);
    expect(await onAccount(userObjectId, account => account.getSite())).toEqual({ error: expect.stringMatching(/Reconnect/) });
  });

  it("reconnects only to the same CRM", async () => {
    const { userObjectId } = await connect(new FakeCrm().install());
    const { url } = unwrap(await hooks().user(userObjectId, "reconnect")) as { url: string };
    expect(await (await fetchWorker(url)).text()).toContain(`value="${ORIGIN}"`);
    const other = await submit(url, "https://other.example.com");
    expect(other.status).toBe(400);
    expect(await other.text()).toContain("This connection is to https://crm.example.com");
  });
});

describe("credentials", () => {
  it("refreshes ahead of expiry, keeping the refresh token that replaces the old one", async () => {
    const crm = new FakeCrm().install();
    const userObjectId = await seedAccount(crm, MEMBER, { lifetimeMs: 60_000 });
    const [{ creds }] = await Promise.all([accountStub(userObjectId).getCredentials(), accountStub(userObjectId).getCredentials()]);
    // Once for both: a second use of the old refresh token would end the connection.
    expect(crm.matching("POST", "/api/oauth/token")).toHaveLength(1);
    const stored = await runInDurableObject(accountStub(userObjectId), async (_i, state) =>
      state.storage.kv.get<{ accessToken: string; refreshToken: string }>("credentials"));
    expect(stored!.accessToken).toBe(creds.accessToken);
    expect(crm.tokens.get(stored!.refreshToken)).toMatchObject({ kind: "refresh" });
    expect(JSON.stringify(creds)).not.toContain("crmr_");
  });

  it("asks the user to reconnect when the CRM refuses the refresh", async () => {
    const crm = new FakeCrm().install();
    const userObjectId = await seedAccount(crm, MEMBER, { lifetimeMs: 60_000 });
    await hooks().installCallback(userObjectId, generateNonce());
    crm.refuseRefresh = true;
    expect(await onAccount(userObjectId, account => account.getCredentials()))
      .toEqual({ error: expect.stringMatching(/Reconnect the CRM account/) });
    expect(await hooks().expiredNotices(userObjectId)).toBe(1);
  });

  it("revokes the connection and forgets everything on disconnect", async () => {
    const crm = new FakeCrm().install();
    const userObjectId = await seedAccount(crm);
    unwrap(await hooks().user(userObjectId, "revoke"));
    expect([...crm.tokens.values()].filter(token => token.kind === "refresh")).toEqual([]);
    expect(await runInDurableObject(accountStub(userObjectId), async (_i, state) => [...state.storage.kv.list()].length)).toBe(0);
  });

  it("refuses to bind another CRM's URL", async () => {
    const userObjectId = await seedAccount(new FakeCrm().install());
    expect(failure(await hooks().user(userObjectId, "getGatekeeperClassFor", "https://other.example.com/")))
      .toMatch(/connection is to https:\/\/crm\.example\.com/);
  });
});
