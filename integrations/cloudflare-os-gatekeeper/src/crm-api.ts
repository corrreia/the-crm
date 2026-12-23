// A thin client for one the-crm workspace's HTTP API, as one person's OAuth connection reaches it:
// under `<origin>/api/connect`, which takes such tokens and serves entries, search, schema, settings
// and plugins' tools. The CRM applies that person's permissions, validation and hooks.
//
// Every answer is `{ success: true, data }` or `{ success: false, error: { code, message } }`.

import { readBytesCapped, readTextCapped } from "@gadgets/gatekeeper-kit/response-body";
import type {
  Collection, CollectionInput, CollectionPatch, CollectionSchema, Dashboard, Entry, EntryFile, EntryWithRelated, Field, FieldInput, FieldPatch,
  Page, PluginTool, SearchHit, Settings, SettingsPatch, Timeline,
} from "./types";

/** Big enough for a page of 100 entries; a larger reply is refused, not buffered. */
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const TIMEOUT_MS = 30_000;
/** For a file's bytes, either way. */
const FILE_TIMEOUT_MS = 120_000;

export type FetchFn = (input: string, init: RequestInit) => Promise<Response>;

/** A refusal or failure of the CRM. `code` is the CRM's machine-readable one when it sent one. */
export class CrmError extends Error {
  constructor(readonly status: number, readonly code: string | undefined, message: string) {
    super(message);
    this.name = "CrmError";
  }
}

/** The token was refused: expired, revoked, or never valid. */
export function isAuthError(error: unknown): boolean {
  return error instanceof CrmError && error.status === 401;
}

/** A definite "this person may not do that", or "there is no such thing". */
export function isDenial(error: unknown): boolean {
  return error instanceof CrmError && (error.status === 403 || error.status === 404);
}

/** Someone saved the entry after the version a write was based on. */
export function isConflict(error: unknown): boolean {
  return error instanceof CrmError && error.code === "CONFLICT";
}

/** What to tell someone whose CRM answers this connector with Cloudflare Access's sign-in page. */
export function accessMessage(origin: string): string {
  return `${origin} is behind Cloudflare Access, which turned this connector away. Its administrator must make ` +
    "/api/connect/*, /api/oauth/register, /api/oauth/token and /api/oauth/revoke public in Access; " +
    "the CRM still checks who is asking on each of them.";
}

/** Whether `response` sends the caller to a sign-in page of Cloudflare Access. */
export function isAccessRedirect(response: Response): boolean {
  if (response.status < 300 || response.status >= 400) return false;
  const location = response.headers.get("location") ?? "";
  return /^https:\/\/[^/]+\.cloudflareaccess\.com\//.test(location) || location.includes("/cdn-cgi/access/login");
}

type RawTool = {
  name: string; description: string; effect: string;
  inputSchema: Record<string, unknown>; outputSchema: Record<string, unknown> | null;
};
type RawCollection = Omit<CollectionSchema, "data" | "filterable">;

type Reply = { success?: boolean; data?: unknown; error?: { code?: unknown; message?: unknown } };

type Args = Record<string, unknown>;

/** A plugin's tool is `<plugin id>__<tool>`; none of the CRM's own has the double underscore. */
const PLUGIN_TOOL = /^[a-z][a-z0-9-]*__[A-Za-z0-9_-]+$/;

/** `value` as the name of a plugin's tool, never one of the CRM's own. */
export function pluginToolName(value: unknown): string {
  if (typeof value !== "string" || value.length > 200 || !PLUGIN_TOOL.test(value)) {
    throw new TypeError("name must be a plugin tool's, as listPluginTools() gives it.");
  }
  return value;
}

/** One workspace, one token. */
export class CrmApi {
  readonly #token: string;
  readonly #fetch: FetchFn;

  constructor(readonly origin: string, accessToken: string, fetchFn?: FetchFn) {
    this.#token = accessToken;
    this.#fetch = fetchFn ?? ((input, init) => fetch(input, init));
  }

  /** The CRM's answer to one request, once it is not a redirect. */
  async #send(method: "GET" | "POST" | "PATCH" | "DELETE", path: string[], query: Args,
              body?: { type: string; content: string | Uint8Array }, timeout = TIMEOUT_MS): Promise<Response> {
    const url = new URL(`${this.origin}/api/connect/${path.map(encodeURIComponent).join("/")}`);
    for (const [key, value] of Object.entries(query)) if (value !== undefined) url.searchParams.set(key, String(value));
    const response = await this.#fetch(url.href, {
      method,
      headers: {
        Authorization: `Bearer ${this.#token}`, Accept: "application/json",
        ...(body ? { "Content-Type": body.type } : {}),
      },
      ...(body ? { body: body.content as BodyInit } : {}),
      redirect: "manual",
      signal: AbortSignal.timeout(timeout),
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new CrmError(response.status, undefined, isAccessRedirect(response)
        ? accessMessage(this.origin) : `the-crm redirected the request (HTTP ${response.status}).`);
    }
    return response;
  }

  async #call<T>(method: "GET" | "POST" | "PATCH" | "DELETE", path: string[],
                 { query = {}, body }: { query?: Args; body?: Args } = {}): Promise<T> {
    return await this.#data<T>(await this.#send(method, path, query,
      body && { type: "application/json", content: JSON.stringify(body) }));
  }

  /** The `data` of a JSON answer, or the refusal it is. */
  async #data<T>(response: Response): Promise<T> {
    const text = await readTextCapped(response, MAX_RESPONSE_BYTES);
    let reply: Reply | null | undefined;
    try {
      reply = JSON.parse(text) as Reply | null;
    } catch {
      // A proxy's HTML error page, say; reported below.
    }
    if (!response.ok) {
      const code = typeof reply?.error?.code === "string" ? reply.error.code : undefined;
      const message = typeof reply?.error?.message === "string" ? reply.error.message.slice(0, 1000) : `HTTP ${response.status}`;
      throw new CrmError(response.status, code, `the-crm refused the request: ${message}${code ? ` (${code})` : ""}`);
    }
    if (reply?.success !== true) throw new CrmError(502, undefined, "the-crm sent a reply this connector does not understand.");
    return reply.data as T;
  }

  // -- plugins --------------------------------------------------------------------------

  /** The tools of the plugins that are on, which this connection and the person's role may use. */
  async listPluginTools(): Promise<PluginTool[]> {
    const { items } = await this.#call<{ items: RawTool[] }>("GET", ["tools"]);
    return items.filter(tool => PLUGIN_TOOL.test(tool.name)).map(({ name, description, effect, inputSchema, outputSchema }) => ({
      name, description: description ?? "",
      // Anything not plainly said to read is taken to change something.
      effect: effect === "read" || effect === "destructive" ? effect : "write",
      inputSchema: inputSchema ?? {}, ...(outputSchema ? { outputSchema } : {}),
    }));
  }

  async callPluginTool(name: string, input: Args): Promise<unknown> {
    return await this.#call<unknown>("POST", ["tools", pluginToolName(name)], { body: input });
  }

  // -- reads ----------------------------------------------------------------------------

  async listCollections(): Promise<Collection[]> {
    const { collections } = await this.#call<{ collections: RawCollection[] }>("GET", ["schema"]);
    return collections.map(({ slug, label, scope, description, fields }) => ({ slug, label, scope, description: description ?? null, fields: fields.map(f => f.slug) }));
  }

  async getCollection(collection: string): Promise<CollectionSchema> {
    const raw = await this.#call<RawCollection & { input: CollectionSchema["data"] }>("GET", ["schema", "collections", collection]);
    const { highlights = [], panels = [], timelineField = null } = raw.layout ?? {};
    return {
      slug: raw.slug, label: raw.label, labelSingular: raw.labelSingular, scope: raw.scope, description: raw.description ?? null,
      icon: raw.icon ?? null, group: raw.group ?? null, titleField: raw.titleField ?? null, listColumns: raw.listColumns ?? [],
      layout: { highlights, panels: panels.map(({ key, place }) => ({ key, place })), timelineField }, plugin: raw.plugin ?? null,
      data: raw.input, filterable: raw.fields.filter(f => f.indexed).map(f => f.slug), fields: raw.fields.map(toField),
    };
  }

  async getSettings(): Promise<Settings> {
    const { name, timezone, currency, locale, dateFormat } = await this.#call<Settings>("GET", ["settings"]);
    return { name, timezone, currency, locale, dateFormat };
  }

  async listEntries(collection: string, options: Args): Promise<Page<Entry>> {
    const { customerId, filter, trash, ...rest } = options;
    const { items, total, nextCursor } = await this.#call<Page<Entry>>("GET", ["entries", collection], {
      query: { ...rest, customer: customerId, filter: filter && JSON.stringify(filter), trash: trash ? "1" : undefined },
    });
    return { items: items.map(toEntry), total, ...(nextCursor ? { nextCursor } : {}) };
  }

  async getEntry(collection: string, id: string): Promise<Entry> {
    return toEntry(await this.#call<Entry>("GET", ["entries", collection, id]));
  }

  async getEntryWithRelated(collection: string, id: string): Promise<EntryWithRelated> {
    const entry = await this.#call<EntryWithRelated>("GET", ["entries", collection, id], { query: { include: "related" } });
    return {
      ...toEntry(entry),
      related: Object.fromEntries(Object.entries(entry.related ?? {}).map(([slug, page]) =>
        [slug, { items: page.items.map(toEntry), total: page.total }])),
    };
  }

  async search(q: string, collections: string[] | undefined, limit: number): Promise<SearchHit[]> {
    const { items } = await this.#call<{ items: SearchHit[] }>("GET", ["search"], {
      query: { q, collections: collections?.join(","), limit },
    });
    return items.map(({ id, collection, customerId, title, updatedAt, snippet }) =>
      ({ id, collection, customerId: customerId ?? null, title, updatedAt, snippet }));
  }

  async getTimeline(customerId: string, limit: number): Promise<Timeline> {
    const { items, more } = await this.#call<Timeline>("GET", ["entries", "customers", customerId, "timeline"], { query: { limit } });
    return { items: items.map(({ at, field, entry }) => ({ at, field, entry: toEntry(entry) })), more };
  }

  async getDashboard(): Promise<Dashboard> {
    const { counts, recent } = await this.#call<Dashboard>("GET", ["dashboard"]);
    return {
      counts,
      recent: recent.map(({ id, collection, customerId, title, updatedAt }) =>
        ({ id, collection, customerId: customerId ?? null, title, updatedAt })),
    };
  }

  // -- writes ---------------------------------------------------------------------------

  async createEntry(collection: string, input: { data: Record<string, unknown>; customerId?: string }): Promise<Entry> {
    return toEntry(await this.#call<Entry>("POST", ["entries", collection], { body: { data: input.data, customerId: input.customerId } }));
  }

  /** Refused with CONFLICT unless the entry is still at `version`. */
  async updateEntry(collection: string, id: string, version: number,
                    patch: { data?: Record<string, unknown>; customerId?: string }): Promise<Entry> {
    return toEntry(await this.#call<Entry>("PATCH", ["entries", collection, id],
      { body: { version, data: patch.data ?? {}, customerId: patch.customerId } }));
  }

  async trashEntry(collection: string, id: string): Promise<void> {
    await this.#call("DELETE", ["entries", collection, id]);
  }

  async restoreEntry(collection: string, id: string): Promise<void> {
    await this.#call("POST", ["entries", collection, id, "restore"]);
  }

  /** For good; a customer with everything they have. */
  async deleteEntry(collection: string, id: string): Promise<void> {
    await this.#call("DELETE", ["entries", collection, id], { query: { permanent: 1 } });
  }

  // -- files ----------------------------------------------------------------------------

  /** The bytes of a file one of the entry's fields holds; one over `maxBytes` is refused, not buffered. */
  async readFile(collection: string, id: string, file: string, maxBytes: number): Promise<Uint8Array> {
    const response = await this.#send("GET", ["entries", collection, id, "files", file], {}, undefined, FILE_TIMEOUT_MS);
    return response.ok ? await readBytesCapped(response, maxBytes) : await this.#data(response);
  }

  /** Kept for a day, unless an entry is saved with it. */
  async uploadFile(name: string, type: string, content: Uint8Array): Promise<EntryFile> {
    return await this.#data(await this.#send("POST", ["files"], { name }, { type, content }, FILE_TIMEOUT_MS));
  }

  // -- structure ------------------------------------------------------------------------

  async createCollection(input: Omit<CollectionInput, "fields">): Promise<void> {
    await this.#call("POST", ["schema", "collections"], { body: input });
  }

  async updateCollection(slug: string, patch: CollectionPatch): Promise<void> {
    await this.#call("PATCH", ["schema", "collections", slug], { body: { ...patch } });
  }

  async reorderCollections(slugs: string[]): Promise<void> {
    await this.#call("POST", ["schema", "collections", "order"], { body: { slugs } });
  }

  /** Refused with COLLECTION_NOT_EMPTY when it has entries, unless `force`. */
  async deleteCollection(slug: string, force: boolean): Promise<void> {
    await this.#call("DELETE", ["schema", "collections", slug], { query: { force: force ? 1 : undefined } });
  }

  async addField(collection: string, field: FieldInput): Promise<void> {
    await this.#call("POST", ["schema", "collections", collection, "fields"], { body: { ...field } });
  }

  async updateField(collection: string, field: string, patch: FieldPatch): Promise<void> {
    await this.#call("PATCH", ["schema", "collections", collection, "fields", field], { body: { ...patch } });
  }

  async reorderFields(collection: string, slugs: string[]): Promise<void> {
    await this.#call("POST", ["schema", "collections", collection, "fields", "order"], { body: { slugs } });
  }

  async deleteField(collection: string, field: string): Promise<void> {
    await this.#call("DELETE", ["schema", "collections", collection, "fields", field]);
  }

  async updateSettings(patch: SettingsPatch): Promise<void> {
    await this.#call("PATCH", ["settings"], { body: { ...patch } });
  }
}

function toField(raw: Field): Field {
  return {
    slug: raw.slug, label: raw.label, type: raw.type, required: raw.required, unique: raw.unique, indexed: raw.indexed,
    searchable: raw.searchable, defaultValue: raw.defaultValue ?? null, options: raw.options ?? null, target: raw.target ?? null,
    min: raw.min ?? null, max: raw.max ?? null, description: raw.description ?? null, system: raw.system, plugin: raw.plugin ?? null,
  };
}

/** The fields the agent is told of: the CRM may add others between releases. */
function toEntry(raw: Entry): Entry {
  return {
    id: raw.id, collection: raw.collection, customerId: raw.customerId ?? null, title: raw.title, data: raw.data ?? {},
    version: raw.version, createdAt: raw.createdAt, updatedAt: raw.updatedAt, deletedAt: raw.deletedAt ?? null,
  };
}
