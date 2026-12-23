// A the-crm, faked at the `fetch` boundary for the workerd suites. Installed with `vi.stubGlobal`,
// which reaches the account and gatekeeper Durable Objects because the test file and every Durable
// Object run in one isolate. Tokens name people; what the token's scope or the person's role does not
// allow is forbidden, and a plugin's tool then is an unknown one, as the CRM answers. Anything unrouted, or sent anywhere but the CRM,
// fails the test.

import { env, runInDurableObject } from "cloudflare:test";
import { vi } from "vitest";
import type { Outcome, Step } from "./worker";
import type { CrmGatekeeperProps } from "../../src/gatekeeper";

export const ORIGIN = "https://crm.example.com";
export const HOST = "crm.example.com";

export type FakeUser = { id: string; role: "viewer" | "member" | "admin"; disabled?: boolean };
export const MEMBER: FakeUser = { id: "user-member", role: "member" };
export const ADMIN: FakeUser = { id: "user-admin", role: "admin" };
export const VIEWER: FakeUser = { id: "user-viewer", role: "viewer" };

export type FakeEntry = {
  id: string; collection: string; customerId: string | null; title: string; data: Record<string, unknown>; version: number;
  createdBy: string | null; createdAt: string; updatedAt: string; deletedAt: string | null;
};

type Args = Record<string, unknown>;
type Refusal = { refused: string };
const refuse = (code: string, message: string): Refusal => ({ refused: `${code}: ${message}` });
const isRefusal = (value: unknown): value is Refusal => typeof value === "object" && value !== null && "refused" in value;

const json = (data: unknown, status = 200) => Response.json(data, { status });
const fail = (status: number, code: string, message: string) => json({ success: false, error: { code, message } }, status);

type FakeField = { slug: string; label: string; type: string; indexed: boolean } & Args;
type FakeCollection = { slug: string; label: string; scope: string; description: string | null; fields: FakeField[] } & Args;
const field = (slug: string, more: Args = {}): FakeField =>
  ({ slug, label: slug, type: "text", required: false, unique: false, indexed: slug === "state", searchable: false, defaultValue: null, options: null,
    target: null, min: null, max: null, description: null, system: false, plugin: null, ...more });
const collection = (slug: string, label: string, scope: string, description: string | null, fields: FakeField[]): FakeCollection =>
  ({ slug, label, labelSingular: label, scope, description, icon: null, group: null, titleField: fields[0]?.slug ?? null, listColumns: [], plugin: null,
    layout: { highlights: [], panels: [], timelineField: null }, fields });
const PLUGIN_TOOLS = [
  { name: "loyalty__ending_soon", description: "Contracts ending soon (Loyalty plugin)", effect: "read" },
  { name: "multibanco__create_reference", description: "Create a payment reference (Multibanco plugin)", effect: "write" },
  { name: "cleaner__purge", description: "Purge old notes (Cleaner plugin)", effect: "destructive" },
  { name: "vague__tool", description: "Says nothing of itself" },
].map(tool => ({ ...tool, inputSchema: { type: "object", properties: {} }, outputSchema: null }));
/** Not a plugin's, so never to be offered or called. */
const CORE_TOOLS = [{ name: "plugin_uninstall", description: "Remove a plugin", effect: "read", inputSchema: {}, outputSchema: null }];
const WRITES = new Set(["entries_create", "entries_update", "entries_trash", "entries_restore",
  ...PLUGIN_TOOLS.filter(tool => tool.effect !== "read").map(tool => tool.name)]);
/** Need the `schema` scope and the admin role. */
const MANAGES = new Set(["collection_create", "collection_update", "collection_delete", "collections_order", "field_create", "field_update",
  "field_delete", "fields_order", "settings_update"]);
const CHANGES = new Set([...WRITES, ...MANAGES, "entries_delete"]);

export class FakeCrm {
  readonly requests: { method: string; url: URL; body?: unknown }[] = [];
  /** The operations that would change something, in order. */
  readonly writes: { name: string; args: Args }[] = [];
  readonly entries = new Map<string, FakeEntry>();
  collections = [
    collection("customers", "Customers", "customer", null, [field("name", { system: true }), field("email")]),
    collection("invoices", "Invoices", "child", "What they owe", [field("number"), field("state")]),
  ];
  settings: Args = { name: "Acme", timezone: "Europe/Lisbon", currency: "EUR", locale: "pt-PT", dateFormat: "DD/MM/YYYY" };
  /** What was uploaded, by id. An entry holds a file once it is saved with its id. */
  readonly files = new Map<string, { id: string; name: string; size: number; type: string; bytes: Uint8Array }>();
  readonly clients = new Map<string, { redirectUris: string[] }>();
  readonly codes = new Map<string, { user: FakeUser; scope: string; codeChallenge: string; clientId: string; redirectUri: string }>();
  readonly tokens = new Map<string, { user: FakeUser; kind: "access" | "refresh"; scope: string; clientId: string; expiresAt: number }>();
  refuseRefresh = false;
  /** Whether Cloudflare Access stands in front of every path. */
  behindAccess = false;
  /** A failure to answer the next write with, after making it. */
  loseNextWrite = false;
  pluginsOn = true;
  /** What the plugins' next run fails with. */
  pluginFailure: string | undefined;
  #next = 1;
  #clock = Date.now();

  install(): this {
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => this.#handle(input, init));
    return this;
  }

  #tick(): string {
    this.#clock += 1000;
    return new Date(this.#clock).toISOString();
  }

  entry(collection: string, data: Record<string, unknown>, customerId?: string): FakeEntry {
    const at = this.#tick();
    const id = `01ENTRY${String(this.#next++).padStart(4, "0")}`;
    const entry: FakeEntry = {
      id, collection, customerId: customerId ?? (collection === "customers" ? id : null), title: String(data.name ?? data.number ?? id),
      data, version: 1, createdBy: null, createdAt: at, updatedAt: at, deletedAt: null,
    };
    this.entries.set(id, entry);
    return entry;
  }

  /** Changes `entry` as a save in the CRM would. */
  touch(entry: FakeEntry, change: Partial<FakeEntry> = {}): void {
    Object.assign(entry, change, { updatedAt: this.#tick(), version: entry.version + 1 });
  }

  grant(user: FakeUser, scope = "write", clientId = "seeded-client", lifetimeMs = 3_600_000) {
    const n = this.#next++;
    this.tokens.set(`crm_${n}`, { user, kind: "access", scope, clientId, expiresAt: Date.now() + lifetimeMs });
    this.tokens.set(`crmr_${n}`, { user, kind: "refresh", scope, clientId, expiresAt: Date.now() + 90 * 86_400_000 });
    return { access_token: `crm_${n}`, refresh_token: `crmr_${n}`, token_type: "Bearer", expires_in: lifetimeMs / 1000, scope };
  }

  matching(method: string, path: string) {
    return this.requests.filter(r => r.method === method && r.url.pathname === path);
  }

  async #handle(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== ORIGIN) throw new Error(`fake CRM: unexpected request to ${url.origin}`);
    if (this.behindAccess) {
      return new Response(null, { status: 302, headers: { Location: "https://acme.cloudflareaccess.com/cdn-cgi/access/login/crm.example.com" } });
    }
    if (/^\/api\/connect\/(files$|entries\/[^/]+\/[^/]+\/files\/)/.test(url.pathname)) return await this.#file(request, url);
    const text = await request.text();
    const form = (request.headers.get("content-type") ?? "").includes("form-urlencoded");
    const body = form ? Object.fromEntries(new URLSearchParams(text)) : text ? JSON.parse(text) : undefined;
    this.requests.push({ method: request.method, url, body });
    switch (`${request.method} ${url.pathname}`) {
      case "POST /api/oauth/register": {
        const clientId = `client-${this.#next++}`;
        this.clients.set(clientId, { redirectUris: body.redirect_uris });
        return json({ client_id: clientId, redirect_uris: body.redirect_uris, token_endpoint_auth_method: "none" }, 201);
      }
      case "POST /api/oauth/token": return await this.#token(form ? body : {});
      case "POST /api/oauth/revoke": {
        // The CRM reads form bodies only, and answers an unknown token the same.
        if (form) this.tokens.delete(body.token);
        return json({});
      }
    }
    if (url.pathname.startsWith("/api/connect/")) return this.#api(request, url, body);
    throw new Error(`fake CRM: ${request.method} ${url.pathname} is not routed`);
  }

  #holder(request: Request) {
    const token = this.tokens.get(request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "");
    return token && token.kind === "access" && token.expiresAt > Date.now() && !token.user.disabled ? token : undefined;
  }

  async #file(request: Request, url: URL): Promise<Response> {
    this.requests.push({ method: request.method, url });
    const token = this.#holder(request);
    if (!token) return fail(401, "INVALID_TOKEN", "Invalid or revoked token");
    if (request.method === "POST") {
      if (token.scope === "read" || token.user.role === "viewer") return fail(403, "FORBIDDEN", "You may not do this");
      const bytes = new Uint8Array(await request.arrayBuffer());
      const id = `01FILE${String(this.#next++).padStart(4, "0")}`;
      const file = { id, name: url.searchParams.get("name")!, size: bytes.byteLength, type: request.headers.get("content-type")! };
      this.files.set(id, { ...file, bytes });
      return json({ success: true, data: file }, 201);
    }
    const [collection, id, , fileId] = url.pathname.slice("/api/connect/entries/".length).split("/");
    const entry = this.#find({ collection, id });
    const held = entry && Object.values(entry.data).some(value => Array.isArray(value) && value.some(file => file.id === fileId));
    return held ? new Response(this.files.get(fileId)!.bytes as BodyInit) : fail(404, "NOT_FOUND", "No such file on this entry");
  }

  #api(request: Request, url: URL, body: Args | undefined): Response {
    const token = this.#holder(request);
    if (!token) return fail(401, "INVALID_TOKEN", "Invalid or revoked token");
    const allowed = (name: string) => MANAGES.has(name) ? ["schema", "admin"].includes(token.scope) && token.user.role === "admin"
      : name === "entries_delete" ? token.scope !== "read" && token.user.role === "admin" : !WRITES.has(name) || (token.scope !== "read" && token.user.role !== "viewer");
    const operation = this.#operation(request.method, url, body ?? {});
    if (!operation) throw new Error(`fake CRM: ${request.method} ${url.pathname} is not routed`);
    const [name, args] = operation;
    if (name === "tools") {
      return json({ success: true, data: { items: [...CORE_TOOLS, ...(this.pluginsOn ? PLUGIN_TOOLS : [])].filter(tool => allowed(tool.name)) } });
    }
    if (name.includes("__") && (!this.pluginsOn || !allowed(name))) return fail(404, "TOOL_NOT_FOUND", `No tool ${name}, or you may not use it`);
    if (!allowed(name)) return fail(403, "FORBIDDEN", "You may not do this");
    if (CHANGES.has(name)) this.writes.push({ name, args });
    const data = this.#tool(name, args);
    if (CHANGES.has(name) && this.loseNextWrite) {
      this.loseNextWrite = false;
      throw new TypeError("network connection lost");
    }
    if (!isRefusal(data)) return json({ success: true, data });
    const [, code, message] = /^([A-Z_]+): ([^\n]*)/.exec(data.refused)!;
    return fail(code === "INTERNAL_ERROR" ? 500 : code === "FORBIDDEN" ? 403 : code.endsWith("NOT_FOUND") ? 404 : code === "CONFLICT" ? 409 : 400, code, message);
  }

  /** What a request asks for, by a name of its own, with its arguments; undefined when the CRM has no such route. */
  #operation(method: string, url: URL, body: Args): [string, Args] | undefined {
    const [area, ...rest] = url.pathname.slice("/api/connect/".length).split("/").map(decodeURIComponent);
    const query = Object.fromEntries(url.searchParams);
    const [collection, id, more] = rest;
    switch (`${method} ${area}/${rest.length}`) {
      case "GET tools/0": return ["tools", {}];
      case "POST tools/1": return [rest[0], body];
      case "GET schema/0": return ["schema_get", {}];
      case "GET schema/2": return ["schema_get", { collection: rest[1] }];
      case "POST schema/1": return ["collection_create", body];
      case "POST schema/2": return rest[1] === "order" ? ["collections_order", body] : undefined;
      case "PATCH schema/2": return ["collection_update", { collection: rest[1], ...body }];
      case "DELETE schema/2": return ["collection_delete", { collection: rest[1], ...query }];
      case "POST schema/3": return ["field_create", { collection: rest[1], ...body }];
      case "POST schema/4": return rest[3] === "order" ? ["fields_order", { collection: rest[1], ...body }] : undefined;
      case "PATCH schema/4": return ["field_update", { collection: rest[1], field: rest[3], ...body }];
      case "DELETE schema/4": return ["field_delete", { collection: rest[1], field: rest[3] }];
      case "PATCH settings/0": return ["settings_update", body];
      case "GET settings/0": return ["settings_get", {}];
      case "GET dashboard/0": return ["dashboard", {}];
      case "GET search/0": return ["search", { ...query, collections: query.collections?.split(",") }];
      case "GET entries/1": return ["entries_list", { ...query, collection, customerId: query.customer }];
      case "POST entries/1": return ["entries_create", { collection, ...body }];
      case "GET entries/2": return ["entries_get", { collection, id, related: query.include === "related" }];
      case "PATCH entries/2": return ["entries_update", { collection, id, ...body }];
      case "DELETE entries/2": return [query.permanent ? "entries_delete" : "entries_trash", { collection, id }];
      case "GET entries/3": return more === "timeline" && collection === "customers" ? ["customer_timeline", { customerId: id }] : undefined;
      case "POST entries/3": return more === "restore" ? ["entries_restore", { collection, id }] : undefined;
    }
    return undefined;
  }

  #find(args: Args, withDeleted = false): FakeEntry | undefined {
    const entry = this.entries.get(String(args.id));
    return entry && entry.collection === args.collection && (withDeleted || !entry.deletedAt) ? entry : undefined;
  }

  #tool(name: string, args: Args): unknown {
    const missing = refuse("NOT_FOUND", "Entry not found");
    const live = [...this.entries.values()].filter(e => !e.deletedAt);
    switch (name) {
      case "schema_get": {
        if (!args.collection) return { collections: this.collections };
        const found = this.collections.find(c => c.slug === args.collection);
        return found ? { ...found, input: { type: "object", properties: {} } } : refuse("COLLECTION_NOT_FOUND", "No such collection");
      }
      case "collection_create": {
        const { slug, label, scope = "child", description = null, ...rest } = args as { slug: string; label: string; scope?: string; description?: string | null };
        this.collections.push({ ...collection(slug, label, scope, description, []), ...rest });
        return {};
      }
      case "collections_order":
        this.collections = (args.slugs as string[]).map(slug => this.collections.find(c => c.slug === slug)!);
        return {};
      case "collection_update":
      case "collection_delete":
      case "field_create":
      case "field_update":
      case "field_delete":
      case "fields_order": return this.#structure(name, args);
      case "settings_update": return Object.assign(this.settings, args);
      case "settings_get": return this.settings;
      case "dashboard": return { counts: { customers: live.length }, recent: [] };
      case "search": {
        const collections = args.collections as string[] | undefined;
        // `invoices` leak through whatever was asked for, to prove the session filters by itself.
        return { items: live.filter(e => (!collections || collections.includes(e.collection) || e.collection === "invoices") &&
          e.title.toLowerCase().includes(String(args.q).toLowerCase()))
          .map(e => ({ id: e.id, collection: e.collection, customerId: e.customerId, title: e.title, updatedAt: e.updatedAt, snippet: e.title })) };
      }
      case "entries_list": {
        const items = [...this.entries.values()].filter(e => e.collection === args.collection && !!e.deletedAt === !!args.trash &&
          (!args.customerId || e.customerId === args.customerId));
        if (args.sort === "createdAt") items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        return { items: items.slice(0, Number(args.limit)), total: items.length };
      }
      case "entries_get": {
        const entry = this.#find(args);
        if (!entry) return missing;
        const invoices = live.filter(e => e.collection === "invoices" && e.customerId === entry.id);
        return { ...entry, ...(args.related ? { related: { invoices: { items: invoices, total: invoices.length } } } : {}) };
      }
      case "customer_timeline":
        return { items: live.filter(e => e.customerId === args.customerId).map(entry => ({ at: entry.updatedAt, field: "createdAt", entry })), more: false };
      case "loyalty__ending_soon": return { contracts: ["C-1"], days: args.days };
      case "multibanco__create_reference":
      case "cleaner__purge":
      case "vague__tool":
        return this.pluginFailure ? { refused: this.pluginFailure } : { done: true };
      case "entries_create":
        if (args.collection === "invoices" && !args.customerId) return refuse("VALIDATION_ERROR", "customerId: Required\n{\"issues\":[]}");
        return this.entry(String(args.collection), args.data as Args, args.customerId as string | undefined);
      case "entries_update": {
        const entry = this.#find(args, true);
        if (!entry) return missing;
        if (args.version !== entry.version) return refuse("CONFLICT", "This entry was changed elsewhere.");
        this.touch(entry, { data: { ...entry.data, ...args.data as Args }, ...(args.customerId ? { customerId: String(args.customerId) } : {}) });
        return entry;
      }
      case "entries_trash": {
        const entry = this.#find(args);
        if (!entry) return missing;
        this.touch(entry, { deletedAt: this.#tick() });
        return { deleted: true };
      }
      case "entries_delete": {
        if (!this.#find(args, true)) return missing;
        this.entries.delete(String(args.id));
        return { deleted: true };
      }
      case "entries_restore": {
        const entry = this.#find(args, true);
        if (!entry) return missing;
        this.touch(entry, { deletedAt: null });
        return entry;
      }
    }
    throw new Error(`fake CRM: no tool ${name}`);
  }

  #structure(name: string, { collection: slug, field: fieldName, force, slugs, ...change }: Args): unknown {
    const found = this.collections.find(c => c.slug === slug);
    if (!found) return refuse("COLLECTION_NOT_FOUND", "No such collection");
    const current = found.fields.find(f => f.slug === fieldName);
    switch (name) {
      case "collection_update": return Object.assign(found, change);
      case "collection_delete":
        if (!force && [...this.entries.values()].some(e => e.collection === slug)) return refuse("COLLECTION_NOT_EMPTY", "It has entries");
        this.collections = this.collections.filter(c => c !== found);
        return { deleted: true };
      case "field_create":
        if (change.type === "select" && !change.options) return refuse("VALIDATION_ERROR", "options: Add at least one option");
        found.fields.push(field(String(change.slug), change));
        return {};
      case "field_update": return current ? Object.assign(current, change) : refuse("NOT_FOUND", "No such field");
      case "field_delete":
        if (current?.system) return refuse("FORBIDDEN", "Built-in fields cannot be deleted");
        found.fields = found.fields.filter(f => f !== current);
        return { deleted: true };
    }
    found.fields = (slugs as string[]).map(wanted => found.fields.find(f => f.slug === wanted)!);
    return {};
  }

  async #token(body: Record<string, string>): Promise<Response> {
    const refused = json({ error: "invalid_grant", error_description: "not valid, or already used" }, 400);
    if (body.grant_type === "authorization_code") {
      const code = this.codes.get(body.code);
      this.codes.delete(body.code);
      if (!code || code.clientId !== body.client_id || code.redirectUri !== body.redirect_uri) return refused;
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body.code_verifier)));
      const challenge = btoa(String.fromCharCode(...digest)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      return challenge === code.codeChallenge ? json(this.grant(code.user, code.scope, code.clientId)) : refused;
    }
    const token = this.tokens.get(body.refresh_token);
    if (this.refuseRefresh || token?.kind !== "refresh" || token.clientId !== body.client_id) return refused;
    // Each refresh replaces both tokens.
    this.tokens.delete(body.refresh_token);
    return json(this.grant(token.user, token.scope, token.clientId));
  }
}

/** Seeds a connected account whose token the CRM accepts, as a completed connect leaves one. */
export async function seedAccount(crm: FakeCrm, user: FakeUser = MEMBER, options: { scope?: string; lifetimeMs?: number } = {}): Promise<string> {
  const { scope = "write", lifetimeMs = 3_600_000 } = options;
  const grant = crm.grant(user, scope, "seeded-client", lifetimeMs);
  const accountId = env.USER_ACCOUNT.newUniqueId();
  await runInDurableObject(env.USER_ACCOUNT.get(accountId), async (_instance, state) => {
    state.storage.kv.put("credentials", {
      accessToken: grant.access_token, refreshToken: grant.refresh_token, expiresAt: Date.now() + lifetimeMs,
      scopes: [scope], origin: ORIGIN, clientId: "seeded-client",
      tokenEndpoint: `${ORIGIN}/api/oauth/token`, revocationEndpoint: `${ORIGIN}/api/oauth/revoke`,
    });
  });
  return accountId.toString();
}

export function accountStub(userObjectId: string) {
  return env.USER_ACCOUNT.get(env.USER_ACCOUNT.idFromString(userObjectId));
}

export function hooks() {
  return env.TEST_HOOKS.get(env.TEST_HOOKS.idFromName("hooks"));
}

export function unwrap<T>(outcome: Outcome<T>): T {
  if ("error" in outcome) throw new Error(outcome.error);
  return outcome.ok;
}

export function failure(outcome: Outcome<unknown>): string {
  if (!("error" in outcome)) throw new Error(`expected a failure, got ${JSON.stringify(outcome.ok)}`);
  return outcome.error;
}

/** A binding of `user`'s connection to drive, and what its reads report. */
export async function bound(options: { collection?: string; user?: FakeUser; scope?: string; access?: "read" | "manage" } = {}) {
  const crm = new FakeCrm().install();
  const userObjectId = await seedAccount(crm, options.user, { scope: options.scope });
  const props: CrmGatekeeperProps = { userObjectId, origin: ORIGIN, ...(options.collection ? { collection: options.collection } : {}),
    ...(options.access ? { access: options.access } : {}) };
  const name = crypto.randomUUID();
  return {
    crm, name, props, userObjectId,
    run: async (...steps: Step[]) => unwrap(await hooks().run(name, props, steps)),
    attempt: async (...steps: Step[]) => failure(await hooks().run(name, props, steps)),
    log: () => hooks().queueLog(name),
    /** The id of the action queued last. */
    last: async () => (await hooks().queueLog(name)).submitted.at(-1)!,
    apply: (actionId: number) => hooks().applyAction(name, props, actionId),
    reject: (actionId: number) => hooks().rejectAction(name, props, actionId),
  };
}
