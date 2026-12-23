// The per-binding gatekeeper Durable Object: one instance per binding of a the-crm connection, to
// the whole workspace or one collection. It owns the binding's action journal and mints the session
// gadgets hold. Every request runs through the account's credential source, as the connected person.

import { DurableObject, RpcTarget, type RpcStub } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
import type {
  ActionKind, ApprovalQueue, Gatekeeper, GatekeeperUserVerifier, GitCache, ResourceDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import { ActionFileStore } from "@gadgets/gatekeeper-kit/action-files";
import { ActionJournal } from "@gadgets/gatekeeper-kit/actions";
import type { CredentialRead } from "@gadgets/gatekeeper-kit/credentials";
import { observerAccessVerifier } from "@gadgets/gatekeeper-kit/observers";
import { actions, type CrmAction, type CrmActionHost, type Kinds } from "./actions";
import { accountSource, requireGranted, type CrmVerifierApi } from "./credentials";
import { CrmApi, pluginToolName } from "./crm-api";
import { MAX_FILES, MAX_FILE_BYTES, checkFiles, fileHandles, filesIn, type AttachFiles, type CheckedFile } from "./files";
import { contentsOf, isLive, replaced } from "./structure-actions";
import {
  collectionSlug, entryId, fieldSlug, includesLevel, levelOf, parseSubresource, resourceUrl, subresourceId, type AccessLevel, type ParsedResource,
} from "./workspace";
import { MAX_OWN_STEPS, OWN_STEP_TTL_MS, leadsTo, ownStepsKey, type OwnStep } from "./versions";
import type {
  Collection, CollectionInput, CollectionPatch, CollectionSchema, Dashboard, Entry, EntryInput, EntryPatch, EntryWithRelated, FieldInput,
  FieldPatch, ListEntriesOptions, NewFile, Page, PluginTool, SearchHit, SearchOptions, Settings, SettingsPatch, TheCrm, Timeline,
} from "./types";
import TYPES_CODE from "./types.txt";

/** What the files of all of a binding's undecided actions may hold. */
const PENDING_FILE_BYTES = 256 * 1024 * 1024;
/** How long bytes no action holds stay, so that those of one being queued are not swept. */
const FILE_GRACE_MS = 60 * 60 * 1000;

export type CrmGatekeeperProps = ParsedResource & { userObjectId: string };

function clampLimit(limit: unknown, max: number, fallback: number): number {
  if (limit === undefined) return fallback;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > max) {
    throw new TypeError(`limit must be a whole number from 1 to ${max}.`);
  }
  return limit;
}

function optionalString(label: string, value: unknown, max = 200): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > max) throw new TypeError(`${label} must be a string of at most ${max} characters.`);
  return value;
}

function record(label: string, value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError(`${label} must be an object.`);
  return value as Record<string, unknown>;
}

/**
 * `value` with only the `keys` it may have. An unknown one is refused rather than dropped, so that
 * what the caller asked for is what the approver sees.
 */
function only<T extends object>(label: string, value: T, keys: readonly (keyof T & string)[]): T {
  const given = record(label, value);
  const unknown = Object.keys(given).find(key => !(keys as readonly string[]).includes(key));
  if (unknown !== undefined) throw new TypeError(`${label} has no ${JSON.stringify(unknown)}. It takes ${keys.join(", ")}.`);
  return Object.fromEntries(Object.entries(given).filter(([, item]) => item !== undefined)) as T;
}

/** A patch that changes something. */
function patchOf<T extends object>(value: T, keys: readonly (keyof T & string)[]): T {
  const patch = only("patch", value, keys);
  if (Object.keys(patch).length === 0) throw new TypeError(`patch must change at least one of ${keys.join(", ")}.`);
  return patch;
}

const FIELD_RULES = ["label", "type", "required", "unique", "indexed", "searchable", "defaultValue", "options", "min", "max", "description"] as const;
const COLLECTION_PROPERTIES = ["label", "labelSingular", "description", "icon", "group", "titleField", "listColumns"] as const;
const SETTINGS = ["name", "timezone", "currency", "locale", "dateFormat"] as const;

/** New fields, each with a slug of its own. */
function newFields(label: string, value: FieldInput[]): FieldInput[] {
  if (!Array.isArray(value) || value.length === 0) throw new TypeError(`${label} must be a non-empty array of fields.`);
  const fields = value.map((field, i) => {
    const clean = only(`${label}[${i}]`, field, ["slug", "target", ...FIELD_RULES]);
    fieldSlug(clean.slug);
    if (clean.target !== undefined) collectionSlug(clean.target);
    return clean;
  });
  const repeated = fields.find((field, i) => fields.findIndex(other => other.slug === field.slug) !== i);
  if (repeated) throw new TypeError(`${label} names "${repeated.slug}" twice.`);
  return fields;
}

/** Refuses an order that does not name each of `current` once. */
function requireOrder(label: string, wanted: string[], current: string[]): void {
  if (wanted.length !== current.length || new Set(wanted).size !== wanted.length || !wanted.every(slug => current.includes(slug))) {
    throw new TypeError(`${label} must name each of these once: ${current.join(", ")}.`);
  }
}

const counted = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** What a session needs from its facet. */
export interface SessionHost {
  readonly resource: ParsedResource;
  readonly host: string;
  /** Runs a read as the connected person. */
  read<T>(op: (api: CrmApi) => Promise<T>): Promise<T>;
  /** Runs the reads a change is prepared with, refusing at once when the binding or its connection is below `level`. */
  prepare<T>(level: AccessLevel, op: (api: CrmApi, read: CredentialRead) => Promise<T>): Promise<T>;
  submit<K extends keyof Kinds>(queue: RpcStub<ApprovalQueue>, kind: K, payload: Kinds[K], fence: CredentialRead): Promise<void>;
  /** Keeps files until their action is decided. */
  hold(files: CheckedFile[]): Promise<AttachFiles["files"]>;
}

@validateRpc()
export class CrmGatekeeperImpl extends DurableObject<Cloudflare.Env, CrmGatekeeperProps> implements Gatekeeper<TheCrm> {
  readonly #creds = accountSource(this.ctx.exports, this.ctx.props.userObjectId);
  readonly #journal = new ActionJournal<CrmAction>(this.ctx.storage.kv, { namespace: "thecrm" });
  readonly #files = new ActionFileStore(this.ctx.storage, {
    filePrefix: "files:", allocationPrefix: "fileAllocations:", maxFileBytes: MAX_FILE_BYTES, maxTotalBytes: PENDING_FILE_BYTES,
  });
  readonly #resource: ParsedResource = { origin: this.ctx.props.origin,
    ...(this.ctx.props.collection !== undefined ? { collection: this.ctx.props.collection } : {}),
    ...(this.ctx.props.access !== undefined ? { access: this.ctx.props.access } : {}) };
  readonly #host = new URL(this.ctx.props.origin).host;

  /** Every read and write goes to this binding's CRM, whatever the account says. */
  #api(creds: { origin: string; accessToken: string }): CrmApi {
    if (creds.origin !== this.#resource.origin) {
      throw new Error("This binding is for another CRM than its connection. Bind the CRM again.");
    }
    return new CrmApi(creds.origin, creds.accessToken);
  }

  readonly #actionHost: CrmActionHost = {
    origin: this.ctx.props.origin,
    write: op => this.#creds.run(creds => op(this.#api(creds))),
    ownVersions: {
      leads: (collection, id, from, to) => leadsTo(this.#ownSteps(collection, id), from, to),
      record: (collection, id, before, after) => {
        const steps = [...this.#ownSteps(collection, id), { before, after, at: Date.now() }];
        this.ctx.storage.kv.put(ownStepsKey(collection, id), steps.slice(-MAX_OWN_STEPS));
      },
    },
    readFile: file => this.#files.read(file),
    releaseFile: file => this.#files.delete(file),
  };

  /** The steps this binding's applied edits made on one entry, those past their lifetime dropped. */
  #ownSteps(collection: string, id: string): OwnStep[] {
    const cutoff = Date.now() - OWN_STEP_TTL_MS;
    return (this.ctx.storage.kv.get<OwnStep[]>(ownStepsKey(collection, id)) ?? []).filter(step => step.at > cutoff);
  }

  readonly #actions = actions.bind(this.#journal, this.#actionHost);

  readonly #sessionHost: SessionHost = {
    resource: this.#resource,
    host: this.#host,
    read: op => this.#creds.run(creds => op(this.#api(creds)), { replayable: true }),
    prepare: async (level, op) => {
      if (!includesLevel(levelOf(this.#resource), level)) {
        throw new Error(level === "manage"
          ? "This connection may not change the CRM's structure or settings, or delete entries for good. Ask the user to connect the CRM again with that access."
          : "This connection only reads the CRM. Ask the user to connect it again with access to edit.");
      }
      return await this.#creds.run((creds, read) => {
        requireGranted(creds.scopes, level);
        return op(this.#api(creds), read);
      }, { replayable: true });
    },
    submit: async (queue, kind, payload, fence) => {
      await this.#actions.submit(queue, kind, payload, { fence });
    },
    hold: async files => {
      const held = new Set(this.#journal.listUndecidedAcrossBranches().flatMap(({ action }) => fileHandles(action)));
      this.#files.pruneUnreferenced(held, Date.now() - FILE_GRACE_MS);
      const kept: AttachFiles["files"] = [];
      for (const { name, type, bytes } of files) kept.push({ name, type, file: await this.#files.capture(bytes) });
      return kept;
    },
  };

  readonly #verifyAccess = observerAccessVerifier<CrmVerifierApi>({
    hasCollectionAccess: (verifier, ids) => verifier.checkSubresourceAccess([...ids]),
  });

  async describe(): Promise<ResourceDescription> {
    const { collection } = this.#resource;
    // Descriptions are visible outside observation authorization, so they name the host and slug only.
    return {
      url: resourceUrl(this.#resource),
      title: collection === undefined ? this.#host : `${this.#host}: ${collection}`,
      snippet: `${collection === undefined ? "the-crm workspace" : `The ${collection} collection of a the-crm workspace`}, ` +
        { read: "to read", edit: "to read and edit entries", manage: "to read, edit entries and change its structure" }[levelOf(this.#resource)],
      suggestedBindingName: collection === undefined ? "CRM" : "CRM_COLLECTION",
      tsType: "TheCrm",
    };
  }

  async getTypeScriptTypes(): Promise<string> {
    return TYPES_CODE;
  }

  async getAutoApprovableActions(): Promise<ActionKind[]> {
    // Only what this binding can ever queue: offering a rule for more would suggest it can do more.
    const level = levelOf(this.#resource);
    return this.#actions.autoApprovableKinds().filter(({ tag }) => includesLevel(level, tag === "manage-structure" ? "manage" : "edit"));
  }

  async startSession(approvalQueue: RpcStub<ApprovalQueue>): Promise<TheCrm> {
    return new TheCrmImpl(this.#sessionHost, approvalQueue.dup());
  }

  async applyAction(actionId: number, _cache: RpcStub<GitCache>): Promise<void> {
    // Fenced on the connection generation each action was queued under: a reconnect retires them.
    await this.#actions.apply(actionId, { generation: (await this.#creds.read()).generation });
  }

  async rejectAction(actionId: number): Promise<void> {
    await this.#actions.reject(actionId);
  }

  async revertAction(_actionId: number): Promise<{ message: string; canRetry: boolean }> {
    return { message: "CRM changes can't be undone automatically. A trashed entry can be restored in the CRM; what was deleted for good can't.", canRetry: false };
  }

  /** A new gatekeeper: no read was ever made without reporting its subresources. */
  async getHistoricalSubresources(): Promise<string[]> {
    return [];
  }

  /**
   * Allows an observer only if their own connection, to this same CRM, can read it (see
   * `UserAccount.checkSubresourceAccess`). Fails the whole call for an ID naming another CRM, which
   * no read through this binding reports.
   */
  async verifyObserverAccess(
      observers: { id: string; verifier: Fetcher<GatekeeperUserVerifier> }[],
      subresources: string[]): Promise<{ allowedObserverIds: string[] }> {
    for (const id of subresources) {
      if (parseSubresource(id) !== this.#host) throw new Error("This subresource ID names another CRM than this binding's.");
    }
    return await this.#verifyAccess(observers, subresources);
  }

  /** Compatibility only: observers are authorized per read, in verifyObserverAccess(). */
  async addObserver(_id: string, _user: Fetcher<GatekeeperUserVerifier>): Promise<void> {}

  /** Compatibility only: there is no observer state to remove. */
  async removeObserver(_id: string): Promise<void> {}
}

// ---------------------------------------------------------------------------
// Session

@validateRpc()
export class TheCrmImpl extends RpcTarget implements TheCrm {
  readonly #host: SessionHost;
  readonly #queue: RpcStub<ApprovalQueue>;

  constructor(host: SessionHost, queue: RpcStub<ApprovalQueue>) {
    super();
    this.#host = host;
    this.#queue = queue;
  }

  [Symbol.dispose](): void {
    this.#queue[Symbol.dispose]();
  }

  /** A collection slug this binding covers. */
  #allow(collection: unknown): string {
    const slug = collectionSlug(collection);
    const bound = this.#host.resource.collection;
    if (bound !== undefined && slug !== bound) {
      throw new Error(`This connection covers only the "${bound}" collection, not "${slug}".`);
    }
    return slug;
  }

  /** Refuses what reads across collections on a binding to one. */
  #wholeCrm(what: string): void {
    const bound = this.#host.resource.collection;
    if (bound !== undefined) throw new Error(`This connection covers only the "${bound}" collection, so it cannot ${what}.`);
  }

  /** Every read discloses the workspace: the CRM lets each of its people read all of it. */
  async #observed(title: string, description: string): Promise<void> {
    await this.#queue.authorizeObservation({ title, description, subresources: [subresourceId(this.#host.host)] });
  }

  async listCollections(): Promise<Collection[]> {
    const all = await this.#host.read(api => api.listCollections());
    const bound = this.#host.resource.collection;
    const collections = bound === undefined ? all : all.filter(collection => collection.slug === bound);
    await this.#observed("Listed CRM collections", `Read ${counted(collections.length, "collection", "collections")} from the CRM's schema.`);
    return collections;
  }

  async getCollection(slug: string): Promise<CollectionSchema> {
    const allowed = this.#allow(slug);
    const collection = await this.#host.read(api => api.getCollection(allowed));
    await this.#observed(`Read the ${allowed} collection's fields`, `Read the schema of \`${allowed}\`.`);
    return collection;
  }

  async getSettings(): Promise<Settings> {
    const settings = await this.#host.read(api => api.getSettings());
    await this.#observed("Read the CRM's settings", "Read the workspace's name, currency, time zone and locale.");
    return settings;
  }

  async listEntries(collection: string, options: ListEntriesOptions = {}): Promise<Page<Entry>> {
    const allowed = this.#allow(collection);
    const { order, trash } = options;
    if (order !== undefined && order !== "asc" && order !== "desc") throw new TypeError('order must be "asc" or "desc".');
    if (trash !== undefined && typeof trash !== "boolean") throw new TypeError("trash must be true or false.");
    const query = {
      customerId: options.customerId === undefined ? undefined : entryId("customerId", options.customerId),
      q: optionalString("q", options.q),
      filter: options.filter === undefined ? undefined : record("filter", options.filter),
      sort: optionalString("sort", options.sort, 64), order, trash,
      limit: clampLimit(options.limit, 100, 20), cursor: optionalString("cursor", options.cursor, 2048),
    };
    const page = await this.#host.read(api => api.listEntries(allowed, query));
    await this.#observed(`Listed ${allowed}`,
      `Read ${counted(page.items.length, "entry", "entries")} of \`${allowed}\`${trash ? " in the trash" : ""}, with their fields.`);
    return page;
  }

  async getEntry(collection: string, id: string): Promise<Entry> {
    const allowed = this.#allow(collection);
    const entry = await this.#host.read(api => api.getEntry(allowed, entryId("id", id)));
    await this.#observed(`Read an entry of ${allowed}`, `Read entry \`${entry.id}\` of \`${allowed}\`, with its fields.`);
    return entry;
  }

  async getEntryWithRelated(collection: string, id: string): Promise<EntryWithRelated> {
    this.#wholeCrm("read related entries");
    const allowed = this.#allow(collection);
    const entry = await this.#host.read(api => api.getEntryWithRelated(allowed, entryId("id", id)));
    const related = Object.values(entry.related).reduce((n, page) => n + page.items.length, 0);
    await this.#observed(`Read an entry of ${allowed} and what surrounds it`,
      `Read entry \`${entry.id}\` of \`${allowed}\` and ${counted(related, "related entry", "related entries")}, with their fields.`);
    return entry;
  }

  async readFile(collection: string, id: string, fileId: string): Promise<Uint8Array> {
    const allowed = this.#allow(collection);
    const [entry, file] = [entryId("id", id), entryId("fileId", fileId)];
    const bytes = await this.#host.read(api => api.readFile(allowed, entry, file, MAX_FILE_BYTES));
    await this.#observed(`Read a file of ${allowed}`, `Read file \`${file}\` of entry \`${entry}\` of \`${allowed}\`.`);
    return bytes;
  }

  async search(q: string, options: SearchOptions = {}): Promise<SearchHit[]> {
    if (typeof q !== "string" || !q.trim() || q.length > 200) throw new TypeError("q must be a search of 1 to 200 characters.");
    const bound = this.#host.resource.collection;
    let collections = bound === undefined ? undefined : [bound];
    if (options.collections !== undefined) {
      if (!Array.isArray(options.collections) || options.collections.length === 0) {
        throw new TypeError("collections must be a non-empty array of collection slugs.");
      }
      collections = options.collections.map(slug => this.#allow(slug));
    }
    const limit = clampLimit(options.limit, 50, 20);
    const found = await this.#host.read(api => api.search(q.trim(), collections, limit));
    // The binding is the boundary, not the query: a hit outside it is dropped.
    const hits = bound === undefined ? found : found.filter(hit => hit.collection === bound);
    await this.#observed("Searched the CRM", `Searched and read ${counted(hits.length, "match", "matches")}.`);
    return hits;
  }

  async getTimeline(customerId: string, options: { limit?: number } = {}): Promise<Timeline> {
    this.#wholeCrm("read a customer's timeline");
    const customer = entryId("customerId", customerId);
    const limit = clampLimit(options.limit, 100, 30);
    const timeline = await this.#host.read(api => api.getTimeline(customer, limit));
    await this.#observed("Read a customer's timeline",
      `Read ${counted(timeline.items.length, "entry", "entries")} of customer \`${customer}\`, with their fields.`);
    return timeline;
  }

  async getDashboard(): Promise<Dashboard> {
    this.#wholeCrm("read the dashboard");
    const dashboard = await this.#host.read(api => api.getDashboard());
    await this.#observed("Read the CRM's dashboard", "Read how many entries each collection has, and the titles of the latest changed.");
    return dashboard;
  }

  // -- plugins --------------------------------------------------------------------------

  async listPluginTools(): Promise<PluginTool[]> {
    this.#wholeCrm("use plugins");
    const tools = await this.#host.read(api => api.listPluginTools());
    await this.#observed("Listed the CRM's plugin tools", `Read what ${counted(tools.length, "plugin tool", "plugin tools")} can do.`);
    return tools;
  }

  async callPluginTool(name: string, input: Record<string, unknown> = {}): Promise<unknown> {
    this.#wholeCrm("use plugins");
    const wanted = pluginToolName(name);
    const args = record("input", input);
    // Asked each time, never taken from the caller: whether it only reads decides if a person must approve.
    const tool = (await this.#host.read(api => api.listPluginTools())).find(candidate => candidate.name === wanted);
    if (!tool) {
      throw new Error(`The CRM offers no tool "${wanted}" to this connection. Its plugin may be off, or the person's role ` +
        "or a connection approved for reading only may not allow it.");
    }
    if (tool.effect === "read") {
      const result = await this.#host.read(api => api.callPluginTool(wanted, args));
      await this.#observed(`Read from ${wanted}`, `Read the answer of the plugin tool \`${wanted}\`.`);
      return result;
    }
    await this.#host.prepare("edit", async (_api, read) => {
      await this.#host.submit(this.#queue, "runPluginTool",
        { name: wanted, description: tool.description, destructive: tool.effect === "destructive", input: args }, read);
    });
    return null;
  }

  // -- writes ---------------------------------------------------------------------------
  //
  // The reads below only prepare an action (its version, title and before-values), so they are not
  // observations: the approver sees what was read, and nothing is returned to the caller.

  async createEntry(collection: string, input: EntryInput): Promise<void> {
    const allowed = this.#allow(collection);
    const body = record("input", input);
    const data = record("input.data", body.data);
    const customerId = body.customerId === undefined ? undefined : entryId("customerId", body.customerId);
    await this.#host.prepare("edit", async (api, read) => {
      const customer = customerId === undefined ? undefined : await api.getEntry("customers", customerId);
      await this.#host.submit(this.#queue, "createEntry", {
        collection: allowed, data, ...(customer ? { customerId: customer.id, customerTitle: customer.title } : {}),
      }, read);
    });
  }

  async updateEntry(collection: string, id: string, patch: EntryPatch): Promise<void> {
    const allowed = this.#allow(collection);
    const body = record("patch", patch);
    const data = body.data === undefined ? undefined : record("patch.data", body.data);
    const customerId = body.customerId === undefined ? undefined : entryId("customerId", body.customerId);
    if ((!data || Object.keys(data).length === 0) && customerId === undefined) {
      throw new TypeError("patch must change data or customerId.");
    }
    await this.#host.prepare("edit", async (api, read) => {
      const entry = await api.getEntry(allowed, entryId("id", id));
      if (data) {
        // Replacing the list would delete files for good, under a kind that may be auto-approved.
        const file = (await api.getCollection(allowed)).fields.find(field => field.type === "file" && Object.hasOwn(data, field.slug));
        if (file) throw new TypeError(`"${file.slug}" holds files: change it with attachFiles() and removeFiles().`);
      }
      await this.#host.submit(this.#queue, "updateEntry", {
        collection: allowed, id: entry.id, title: entry.title, version: entry.version,
        patch: { ...(data ? { data } : {}), ...(customerId !== undefined ? { customerId } : {}) },
        before: {
          data: Object.fromEntries(Object.keys(data ?? {}).map(key => [key, entry.data[key] ?? null])),
          customerId: entry.customerId,
        },
      }, read);
    });
  }

  async attachFiles(collection: string, id: string, field: string, files: NewFile[]): Promise<void> {
    const allowed = this.#allow(collection);
    const slug = fieldSlug(field);
    const checked = checkFiles(files);
    await this.#host.prepare("edit", async (api, read) => {
      const { entry, current } = await fileField(api, allowed, entryId("id", id), slug);
      if (current.length + checked.length > MAX_FILES) throw new Error(`"${slug}" already has ${current.length} files, and holds at most ${MAX_FILES}.`);
      await this.#host.submit(this.#queue, "attachFiles",
        { collection: allowed, id: entry.id, title: entry.title, field: slug, files: await this.#host.hold(checked) }, read);
    });
  }

  async removeFiles(collection: string, id: string, field: string, fileIds: string[]): Promise<void> {
    const allowed = this.#allow(collection);
    const slug = fieldSlug(field);
    if (!Array.isArray(fileIds) || fileIds.length === 0) throw new TypeError("fileIds must be a non-empty array of file ids.");
    await this.#host.prepare("edit", async (api, read) => {
      const { entry, current } = await fileField(api, allowed, entryId("id", id), slug);
      const files = [...new Set(fileIds)].map(wanted => {
        const file = current.find(candidate => candidate.id === wanted);
        if (!file) throw new Error(`"${slug}" of this entry has no file ${JSON.stringify(wanted)}.`);
        return { id: file.id, name: file.name, size: file.size, type: file.type };
      });
      await this.#host.submit(this.#queue, "removeFiles", { collection: allowed, id: entry.id, title: entry.title, field: slug, files }, read);
    });
  }

  async trashEntry(collection: string, id: string): Promise<void> {
    const allowed = this.#allow(collection);
    await this.#host.prepare("edit", async (api, read) => {
      const entry = await api.getEntry(allowed, entryId("id", id));
      await this.#host.submit(this.#queue, "trashEntry",
        { collection: allowed, id: entry.id, title: entry.title, version: entry.version }, read);
    });
  }

  async restoreEntry(collection: string, id: string): Promise<void> {
    const allowed = this.#allow(collection);
    const trashed = entryId("id", id);
    await this.#host.prepare("edit", async (api, read) => {
      // Only for the approver, so the newest page of the trash is enough to look for it in.
      const { items } = await api.listEntries(allowed, { trash: true, sort: "updatedAt", order: "desc", limit: 100 });
      const title = items.find(entry => entry.id === trashed)?.title;
      await this.#host.submit(this.#queue, "restoreEntry", { collection: allowed, id: trashed, ...(title ? { title } : {}) }, read);
    });
  }
  // -- structure ------------------------------------------------------------------------

  /** Queues one change of the structure, from what `prepare` reads. */
  async #manage<K extends keyof Kinds>(kind: K, prepare: (api: CrmApi) => Promise<Kinds[K]> | Kinds[K]): Promise<void> {
    await this.#host.prepare("manage", async (api, read) => {
      await this.#host.submit(this.#queue, kind, await prepare(api), read);
    });
  }

  async createCollection(input: CollectionInput): Promise<void> {
    this.#wholeCrm("create collections");
    const clean = only("input", input, ["slug", "scope", "fields", ...COLLECTION_PROPERTIES]);
    const slug = collectionSlug(clean.slug);
    const fields = newFields("input.fields", clean.fields);
    // The CRM takes these before the fields exist, and so does not check them.
    for (const named of [...(clean.titleField === undefined ? [] : [clean.titleField]), ...(clean.listColumns ?? [])]) {
      if (!fields.some(field => field.slug === named)) throw new TypeError(`"${named}" is not one of input.fields.`);
    }
    await this.#manage("createCollection", async api => {
      if ((await api.listCollections()).some(collection => collection.slug === slug)) throw new Error(`The CRM already has a collection "${slug}".`);
      return { input: { ...clean, fields } };
    });
  }

  async updateCollection(slug: string, patch: CollectionPatch): Promise<void> {
    this.#wholeCrm("change collections, only its fields");
    const collection = collectionSlug(slug);
    const clean = patchOf(patch, [...COLLECTION_PROPERTIES, "layout"]);
    if (clean.layout) clean.layout = only("patch.layout", clean.layout, ["highlights", "panels", "timelineField"]);
    await this.#manage("updateCollection", async api => {
      const current = await api.getCollection(collection);
      return { collection, label: current.label, patch: clean, before: replaced(current, clean) };
    });
  }

  async reorderCollections(slugs: string[]): Promise<void> {
    this.#wholeCrm("reorder collections");
    await this.#manage("reorderCollections", async api => {
      const before = (await api.listCollections()).map(collection => collection.slug);
      requireOrder("slugs", slugs, before);
      return { slugs, before };
    });
  }

  async deleteCollection(slug: string, options: { deleteEntries?: boolean } = {}): Promise<void> {
    this.#wholeCrm("delete collections");
    const collection = collectionSlug(slug);
    const deleteEntries = options.deleteEntries === true;
    await this.#manage("deleteCollection", async api => {
      const { label } = await api.getCollection(collection);
      const { entries, newest } = await contentsOf(api, collection);
      if (entries > 0 && !deleteEntries) {
        throw new Error(`"${collection}" has ${counted(entries, "entry", "entries")}, the trash included. Pass deleteEntries: true to delete them too.`);
      }
      return { collection, label, entries, newest, deleteEntries };
    });
  }

  async addFields(collection: string, fields: FieldInput[]): Promise<void> {
    const allowed = this.#allow(collection);
    const clean = newFields("fields", fields);
    await this.#manage("addFields", async api => {
      const current = await api.getCollection(allowed);
      const taken = clean.find(field => current.fields.some(other => other.slug === field.slug));
      if (taken) throw new Error(`"${allowed}" already has a field "${taken.slug}".`);
      return { collection: allowed, label: current.label, fields: clean };
    });
  }

  async updateField(collection: string, field: string, patch: FieldPatch): Promise<void> {
    const allowed = this.#allow(collection);
    const slug = fieldSlug(field);
    const clean = patchOf(patch, FIELD_RULES);
    await this.#manage("updateField", async api => {
      const current = fieldOf(await api.getCollection(allowed), slug);
      return { collection: allowed, field: slug, label: current.label, patch: clean, before: replaced(current, clean) };
    });
  }

  async reorderFields(collection: string, fields: string[]): Promise<void> {
    const allowed = this.#allow(collection);
    await this.#manage("reorderFields", async api => {
      const current = await api.getCollection(allowed);
      const before = current.fields.map(field => field.slug);
      requireOrder("fields", fields, before);
      return { collection: allowed, label: current.label, fields, before };
    });
  }

  async deleteField(collection: string, field: string): Promise<void> {
    const allowed = this.#allow(collection);
    const slug = fieldSlug(field);
    await this.#manage("deleteField", async api => {
      const { label, type } = fieldOf(await api.getCollection(allowed), slug);
      return { collection: allowed, field: slug, label, type, entries: (await contentsOf(api, allowed)).entries };
    });
  }

  async updateSettings(patch: SettingsPatch): Promise<void> {
    this.#wholeCrm("change the settings");
    const clean = patchOf(patch, SETTINGS);
    await this.#manage("updateSettings", async api => ({ patch: clean, before: replaced(await api.getSettings(), clean) }));
  }

  async deleteEntry(collection: string, id: string): Promise<void> {
    const allowed = this.#allow(collection);
    // A customer goes with everything they have in the other collections.
    if (allowed === "customers") this.#wholeCrm("delete customers for good");
    const trashed = entryId("id", id);
    await this.#manage("deleteEntry", async api => {
      if (await isLive(api, allowed, trashed)) throw new Error("Only an entry in the trash can be deleted for good. Move it there with trashEntry() first.");
      // Only for the approver, as in restoreEntry().
      const { items } = await api.listEntries(allowed, { trash: true, sort: "updatedAt", order: "desc", limit: 100 });
      const title = items.find(entry => entry.id === trashed)?.title;
      return { collection: allowed, id: trashed, ...(title ? { title } : {}) };
    });
  }
}

/** An entry and what its `file` field `slug` holds. */
async function fileField(api: CrmApi, collection: string, id: string, slug: string) {
  if (fieldOf(await api.getCollection(collection), slug).type !== "file") throw new TypeError(`"${slug}" is not a file field.`);
  const entry = await api.getEntry(collection, id);
  return { entry, current: filesIn(entry.data[slug]) };
}

function fieldOf(collection: CollectionSchema, slug: string): CollectionSchema["fields"][number] {
  const field = collection.fields.find(candidate => candidate.slug === slug);
  if (!field) throw new Error(`"${collection.slug}" has no field "${slug}".`);
  return field;
}
