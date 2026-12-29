import { encodeValue, searchText, validateData, validationError } from "../entries/codec.js";
import { EntryTable, ftsQuery, type Entry, type EntryRef, type ListQuery } from "../entries/table.js";
import type { CustomerOp, IndexOp, Related } from "../customer/runtime.js";
import { CrmError, one, q, type SqlValue } from "../db/driver.js";
import { MAX_HOOK_DEPTH } from "../events/outbox.js";
import type { InvocationScope } from "../plugins/context.js";
import { isCancel } from "../plugins/manager.js";
import type { HookName, HookSignatures } from "../plugins/types.js";
import { chosenTimeline, defaultTimeline, timelineRoute } from "../schema/timeline.js";
import { BELONGS_TO, CUSTOMERS, livesInCustomer, type CollectionDef } from "../schema/types.js";
import { isRecord, nowIso, ulid } from "../util.js";
import type { WorkspaceRuntime } from "./runtime.js";

export interface CreateInput {
	data?: unknown;
	/** The customer a child entry belongs to. */
	customerId?: unknown;
}

export interface UpdateInput {
	data?: unknown;
	/** A child entry's new customer: it moves to that customer's database. */
	customerId?: unknown;
	/** The version the caller edited; the save fails if the entry changed since. */
	version?: unknown;
}

export interface Located {
	def: CollectionDef;
	id: string;
	/** Null for global collections, whose entries live in the directory. */
	customerId: string | null;
}

export interface Timeline {
	items: Array<{ at: string; field: string; entry: Entry }>;
	more: boolean;
	undated: { items: Entry[]; total: number };
}

export type EntryWithRelated = Entry & { related?: Related };

const MAX_IMPORT_CUSTOMERS = 200;
const MAX_IMPORT_ENTRIES = 500;
const MAX_IMPORT_TOTAL = 5000;

const CONFLICT_MESSAGE = "This entry was changed elsewhere. Reload to see the latest version.";

function changedKeys(before: Record<string, unknown> | undefined, after: Record<string, unknown>): string[] {
	return Object.keys(after).filter((k) => JSON.stringify(before?.[k] ?? null) !== JSON.stringify(after[k] ?? null));
}

/**
 * Every read and write of entries goes through here. The directory decides
 * (permissions, validation, hooks, uniqueness); the customer's object
 * stores; the directory's index mirrors what lists need.
 */
export class EntryService {
	private tables = new Map<string, EntryTable>();
	private tablesVersion = -1;

	constructor(private readonly rt: WorkspaceRuntime) {}

	// ── Tables ──

	/** The table that answers lists: the truth for global collections, the copy for the rest. */
	table(def: CollectionDef): EntryTable {
		const version = this.rt.schema.version();
		if (version !== this.tablesVersion) {
			this.tables.clear();
			this.tablesVersion = version;
		}
		let table = this.tables.get(def.slug);
		if (!table) {
			table = new EntryTable(this.rt.db, def, livesInCustomer(def) ? "projection" : "global");
			this.tables.set(def.slug, table);
		}
		return table;
	}

	/** Build the directory's tables from the schema. Runs after every schema change. */
	syncTables(): void {
		const all = this.rt.schema.list();
		EntryTable.sync(this.rt.db, all.filter((d) => !livesInCustomer(d)), "global");
		EntryTable.sync(this.rt.db, all.filter(livesInCustomer), "projection");
		this.rt.files.dropFieldless(all);
		this.rt.setMeta("tables_version", String(this.rt.schema.version()));
		this.tablesVersion = -1;
	}

	// ── Customer objects ──

	private async call<T>(customerId: string, op: CustomerOp): Promise<T> {
		const client = this.rt.customers(customerId);
		const schemaVersion = this.rt.schema.version();
		let response = await client.exec({ customerId, schemaVersion, op });
		if ("stale" in response && response.stale) {
			response = await client.exec({ customerId, schemaVersion, op, snapshot: this.rt.schema.snapshot() });
		}
		if ("stale" in response && response.stale) throw new CrmError("SCHEMA_STALE", "The schema changed during the request; try again", 503);
		if ("error" in response) {
			const { code, message, status, details } = response.error;
			throw new CrmError(code, message, status, details);
		}
		if ("ops" in response && response.ops.length) this.applyIndexOps(response.ops);
		return (response as { result: T }).result;
	}

	/**
	 * Mirror customers' changes. Idempotent and order-safe: a copy never goes
	 * back to an older version, and deletes name the customer they came from.
	 */
	applyIndexOps(ops: IndexOp[]): void {
		this.rt.db.transaction(() => {
			for (const op of ops) {
				if (op.kind === "purge") {
					this.rt.files.dropCustomer(op.customerId);
					for (const def of this.rt.schema.list().filter(livesInCustomer)) {
						const name = q(this.table(def).name);
						for (const row of this.rt.db.all(`SELECT id FROM ${name} WHERE customer_id = ?`, [op.customerId])) this.unindexSearch(def.slug, String(row.id));
						this.rt.db.run(`DELETE FROM ${name} WHERE customer_id = ?`, [op.customerId]);
					}
					continue;
				}
				if (op.kind === "delete" && !op.moved) this.rt.files.dropEntry(op.id);
				const def = this.rt.schema.get(op.collection);
				if (!def || !livesInCustomer(def)) continue;
				const table = this.table(def);
				if (op.kind === "delete") {
					const removed = this.rt.db.run(`DELETE FROM ${q(table.name)} WHERE id = ? AND customer_id = ?`, [op.id, op.customerId]).changes;
					if (removed) this.unindexSearch(def.slug, op.id);
					continue;
				}
				const current = one(this.rt.db, `SELECT version FROM ${q(table.name)} WHERE id = ?`, [String(op.row.id)]);
				// Same version, same content: a customer's object resending what the directory already has.
				if (current && Number(current.version) >= Number(op.row.version)) continue;
				table.upsert(op.row);
				if (op.row.customer_id != null) this.rt.files.moved(String(op.row.id), String(op.row.customer_id));
				this.indexSearch(def.slug, String(op.row.id), op.row.deleted_at == null ? op.search : null);
			}
		});
	}

	private indexSearch(collection: string, id: string, text: { title: string; body: string } | null): void {
		this.unindexSearch(collection, id);
		if (text && (text.title || text.body)) {
			this.rt.db.run(`INSERT INTO _crm_search (collection, id, title, body) VALUES (?, ?, ?, ?)`, [collection, id, text.title, text.body]);
			this.rt.db.run(`INSERT INTO _crm_search_rows (collection, id, row) VALUES (?, ?, last_insert_rowid())`, [collection, id]);
		}
	}

	/** By rowid: FTS5 cannot look up its UNINDEXED columns without scanning every row. */
	private unindexSearch(collection: string, id: string): void {
		const found = one(this.rt.db, `SELECT row FROM _crm_search_rows WHERE collection = ? AND id = ?`, [collection, id]);
		if (!found) return;
		this.rt.db.run(`DELETE FROM _crm_search WHERE rowid = ?`, [Number(found.row)]);
		this.rt.db.run(`DELETE FROM _crm_search_rows WHERE collection = ? AND id = ?`, [collection, id]);
	}

	// ── Reads ──

	/** Find an entry, and where it lives. */
	locate(collection: string, id: string, opts: { withDeleted?: boolean } = {}): Located {
		const def = this.rt.schema.require(collection);
		const row = this.table(def).getRow(id, { withDeleted: opts.withDeleted });
		if (!row) throw new CrmError("NOT_FOUND", `No ${def.labelSingular.toLowerCase()} "${id}"`, 404);
		return { def, id: String(row.id), customerId: livesInCustomer(def) ? String(row.customer_id) : null };
	}

	async get(collection: string, id: string, opts: { withDeleted?: boolean; related?: boolean } = {}): Promise<EntryWithRelated> {
		const at = this.locate(collection, id, opts);
		if (!at.customerId) {
			const table = this.table(at.def);
			return table.toEntry(table.getRow(at.id, { withDeleted: true })!);
		}
		const entry = await this.call<EntryWithRelated | null>(at.customerId, {
			op: "get",
			collection,
			id: at.id,
			withDeleted: opts.withDeleted,
			related: opts.related,
		});
		if (!entry) throw new CrmError("NOT_FOUND", `No ${at.def.labelSingular.toLowerCase()} "${id}"`, 404);
		return entry;
	}

	/**
	 * Lists come from the directory. For customers' collections the entries
	 * carry the indexed copy of their fields; open one entry for the rest.
	 */
	list(collection: string, query: ListQuery): { items: Entry[]; total: number; nextCursor?: string } {
		const def = this.rt.schema.require(collection);
		const table = this.table(def);
		const page = table.list(query);
		return { items: page.rows.map((r) => table.toEntry(r)), total: page.total, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) };
	}

	/**
	 * What leads to an entry, by the dates its collection's timeline goes by,
	 * latest first. A chosen timeline also says what has no date yet. No
	 * cursor: dates of different collections do not page together, and what
	 * leads to one entry is little, so "more" asks again with a larger limit.
	 */
	timeline(collection: string, id: string, limit: number): Timeline {
		const { def } = this.locate(collection, id);
		const get = (slug: string) => this.rt.schema.get(slug);
		const chosen = chosenTimeline(get, def);
		if (!chosen && def.scope !== "customer") throw new CrmError("NOT_FOUND", `${def.label} have no timeline; choose one in the collection's layout`, 404);
		const items: Timeline["items"] = [];
		const undated: Timeline["undated"] = { items: [], total: 0 };
		let total = 0;
		for (const source of chosen ?? defaultTimeline(this.rt.schema.list())) {
			const route = timelineRoute(get, def.slug, source)!;
			const table = this.table(route[0]!);
			const steps = source.path.map((step, i) => ({ table: this.table(route[i]!), column: step === BELONGS_TO ? "customer_id" : step }));
			const dates = source.fallback ? [source.date, source.fallback] : [source.date];
			const dated = table.leadingTo(id, steps, dates, { limit });
			total += dated.total;
			for (const row of dated.rows) {
				const entry = table.toEntry(row);
				const field = dates.find((d) => entry.data[d])!;
				items.push({ at: String(entry.data[field]), field, entry });
			}
			if (!chosen) continue;
			const rest = table.leadingTo(id, steps, dates, { limit, undated: true });
			undated.total += rest.total;
			undated.items.push(...rest.rows.map((row) => table.toEntry(row)));
		}
		items.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
		return { items: items.slice(0, limit), more: total > limit, undated: { items: undated.items.slice(0, limit), total: undated.total } };
	}

	search(text: string, opts: { collections?: string[]; limit?: number } = {}): Array<EntryRef & { snippet: string }> {
		const match = ftsQuery(text);
		if (!match) return [];
		const limit = Math.min(Math.max(Number(opts.limit) || 20, 1), 100);
		const known = new Set(this.rt.schema.list().map((d) => d.slug));
		const wanted = (opts.collections ?? []).filter((c) => known.has(c));
		const params: SqlValue[] = [match];
		let filter = "";
		if (wanted.length) {
			filter = ` AND collection IN (${wanted.map(() => "?").join(", ")})`;
			params.push(...wanted);
		}
		const hits = this.rt.db.all(
			`SELECT collection, id, snippet(_crm_search, 3, '<mark>', '</mark>', '…', 12) AS snippet
			 FROM _crm_search WHERE _crm_search MATCH ?${filter} ORDER BY rank LIMIT ?`,
			[...params, limit * 2],
		);
		const out: Array<EntryRef & { snippet: string }> = [];
		for (const hit of hits) {
			const def = this.rt.schema.get(String(hit.collection));
			if (!def) continue;
			const table = this.table(def);
			const row = table.getRow(String(hit.id));
			if (!row) continue;
			out.push({ ...table.refOf(row), snippet: escapeSnippet(String(hit.snippet ?? "")) });
			if (out.length >= limit) break;
		}
		return out;
	}

	// ── Writes ──

	/** Run a "before" pipeline. Each handler sees the previous one's output; any can cancel. */
	async runBefore<H extends HookName, V>(hook: H, event: HookSignatures[H][0], key: string, scope: InvocationScope): Promise<V> {
		let current = (event as unknown as Record<string, unknown>)[key] as V;
		if (scope.depth > MAX_HOOK_DEPTH) return current;
		const exclude = scope.origin.source === "plugin" ? scope.origin.pluginId : undefined;
		for (const sub of this.rt.plugins.subscribers(hook, { exclude })) {
			let result: unknown;
			try {
				result = await this.rt.plugins.invoke(sub.plugin, hook, { ...event, [key]: current }, scope, sub.hook.timeout);
			} catch (error) {
				if (sub.hook.errorPolicy === "continue") {
					this.rt.log({ level: "warn", plugin: sub.plugin.manifest.id, message: `${hook} failed; continuing`, data: String(error) });
					continue;
				}
				throw new CrmError("SAVE_REJECTED", `${sub.plugin.manifest.name} rejected the change`, 422, {
					pluginId: sub.plugin.manifest.id,
					reason: error instanceof Error ? error.message : String(error),
				});
			}
			if (isCancel(result)) {
				throw new CrmError("SAVE_REJECTED", String(result.reason || "Cancelled by a plugin"), 422, {
					pluginId: sub.plugin.manifest.id,
					reason: String(result.reason || "Cancelled"),
				});
			}
			if (result === undefined || result === null) continue;
			// Reading an entry is what a plugin was given to see it; changing what people save is writing.
			if (hook === "entry:beforeSave" && !sub.plugin.manifest.capabilities.includes("entries:write")) {
				this.rt.log({ level: "warn", plugin: sub.plugin.manifest.id, message: `${hook} returned data, which needs entries:write; ignored` });
				continue;
			}
			current = result as V;
		}
		return current;
	}

	/** Unique fields are unique per workspace, checked against the directory. */
	private checkUnique(def: CollectionDef, values: Record<string, unknown>, exceptId: string | null): void {
		const table = this.table(def);
		for (const field of def.fields.filter((f) => f.unique)) {
			const value = values[field.slug];
			if (value === undefined || value === null || value === "" || !table.field(field.slug)) continue;
			const clash = one(
				this.rt.db,
				`SELECT id FROM ${q(table.name)} WHERE ${q(field.slug)} = ? AND deleted_at IS NULL AND id IS NOT ? LIMIT 1`,
				[encodeValue(field, value), exceptId],
			);
			if (clash) throw validationError([{ path: field.slug, message: "Another entry already has this value" }]);
		}
	}

	/** References must point at entries that exist. */
	private checkReferences(def: CollectionDef, values: Record<string, unknown>): void {
		for (const field of def.fields.filter((f) => f.type === "reference" && f.target)) {
			const value = values[field.slug];
			if (value === undefined || value === null) continue;
			const target = this.rt.schema.get(field.target!);
			if (target && !this.table(target).getRow(String(value))) {
				throw validationError([{ path: field.slug, message: `No ${target.labelSingular.toLowerCase()} "${value}"` }]);
			}
		}
	}

	private requireCustomer(id: unknown): string {
		if (typeof id !== "string" || !id) throw validationError([{ path: "customerId", message: "Pick the customer this belongs to" }]);
		if (!this.table(this.rt.schema.require(CUSTOMERS)).getRow(id)) throw validationError([{ path: "customerId", message: `No customer "${id}"` }]);
		return id;
	}

	async create(collection: string, input: CreateInput, scope: InvocationScope, opts: { createdBy?: string | null } = {}): Promise<Entry> {
		const def = this.rt.schema.require(collection);
		const id = ulid(this.rt.now());
		const customerId = def.scope === "customer" ? id : def.scope === "child" ? this.requireCustomer(input.customerId) : null;
		const files = (values: Record<string, unknown>) => this.rt.files.resolve(def, values, id);
		const validated = files(validateData(def, input.data ?? {}, "create"));
		const data = await this.runBefore<"entry:beforeSave", Record<string, unknown>>(
			"entry:beforeSave",
			{ collection, isNew: true, customerId, data: validated, previous: null, origin: scope.origin },
			"data",
			scope,
		);
		const values = data === validated ? validated : files(validateData(def, data, "create"));
		this.checkUnique(def, values, null);
		this.checkReferences(def, values);
		const now = nowIso(this.rt.now);
		const createdBy = opts.createdBy ?? null;

		const entry = await this.rt.files.attaching(def, id, customerId, values, async () => {
			if (customerId) return this.call<Entry>(customerId, { op: "create", collection, id, values, createdBy, now });
			return this.rt.db.transaction(() => {
				const table = this.table(def);
				table.insert({ ...table.encodeData(values), id, customer_id: null, created_by: createdBy, created_at: now, updated_at: now, deleted_at: null, version: 1 });
				const created = table.toEntry(table.getRow(id)!);
				this.indexSearch(collection, id, searchText(def, created.data));
				return created;
			});
		});
		this.rt.db.transaction(() =>
			this.rt.outbox.enqueue("entry:afterSave", { collection, entry, previous: null, isNew: true, changes: Object.keys(entry.data), origin: scope.origin }, scope),
		);
		return entry;
	}

	async update(collection: string, id: string, input: UpdateInput, scope: InvocationScope): Promise<Entry> {
		const at = this.locate(collection, id, { withDeleted: true });
		const previous = await this.get(collection, at.id, { withDeleted: true });
		let expectedVersion: number | undefined;
		if (input.version !== undefined && input.version !== null) {
			expectedVersion = Number(input.version);
			if (!Number.isInteger(expectedVersion)) throw validationError([{ path: "version", message: "Must be a whole number" }]);
			if (expectedVersion !== previous.version) throw new CrmError("CONFLICT", CONFLICT_MESSAGE, 409);
		}
		let moveTo: string | null = null;
		if (input.customerId !== undefined && input.customerId !== at.customerId) {
			if (at.def.scope !== "child") throw validationError([{ path: "customerId", message: "Only entries that belong to a customer can move" }]);
			moveTo = this.requireCustomer(input.customerId);
		}
		const files = (values: Record<string, unknown>) => this.rt.files.resolve(at.def, values, at.id, previous.data);
		const validated = files(validateData(at.def, input.data ?? {}, "update"));
		const data = await this.runBefore<"entry:beforeSave", Record<string, unknown>>(
			"entry:beforeSave",
			{ collection, id: at.id, isNew: false, customerId: moveTo ?? at.customerId, data: validated, previous, origin: scope.origin },
			"data",
			scope,
		);
		const values = data === validated ? validated : files(validateData(at.def, data, "update"));
		this.checkUnique(at.def, values, at.id);
		this.checkReferences(at.def, values);

		let entry = await this.rt.files.attaching(at.def, at.id, at.customerId, values, () =>
			this.write(at, { values, now: nowIso(this.rt.now), expectedVersion: previous.version }),
		);
		this.rt.files.dropRemoved(at.def, at.id, previous.data, entry.data);
		if (moveTo) entry = await this.move(at, moveTo);
		const changes = changedKeys(previous.data, entry.data);
		if (moveTo) changes.push("customerId");
		this.rt.db.transaction(() =>
			this.rt.outbox.enqueue("entry:afterSave", { collection, entry, previous: stripRelated(previous), isNew: false, changes, origin: scope.origin }, scope),
		);
		return entry;
	}

	/** Write to the new customer first: if the delete then fails, the entry exists twice, never zero times. */
	private async move(at: Located, toCustomer: string): Promise<Entry> {
		const row = await this.call<Record<string, SqlValue>>(at.customerId!, { op: "getRow", collection: at.def.slug, id: at.id });
		const entry = await this.call<Entry>(toCustomer, { op: "insertRow", collection: at.def.slug, row });
		await this.call<boolean>(at.customerId!, { op: "delete", collection: at.def.slug, id: at.id, moved: true });
		return entry;
	}

	private async write(at: Located, change: { values: Record<string, unknown>; now: string; deletedAt?: string | null; expectedVersion?: number }): Promise<Entry> {
		if (at.customerId) return this.call<Entry>(at.customerId, { op: "update", collection: at.def.slug, id: at.id, ...change });
		return this.rt.db.transaction(() => {
			const table = this.table(at.def);
			const current = table.getRow(at.id, { withDeleted: true });
			if (!current) throw new CrmError("NOT_FOUND", "Entry not found", 404);
			if (change.expectedVersion !== undefined && Number(current.version) !== change.expectedVersion) throw new CrmError("CONFLICT", CONFLICT_MESSAGE, 409);
			const set: Record<string, SqlValue> = { ...table.encodeData(change.values), updated_at: change.now, version: Number(current.version) + 1 };
			if (change.deletedAt !== undefined) set.deleted_at = change.deletedAt;
			table.update(at.id, set);
			const entry = table.toEntry(table.getRow(at.id, { withDeleted: true })!);
			this.indexSearch(at.def.slug, at.id, entry.deletedAt ? null : searchText(at.def, entry.data));
			return entry;
		});
	}

	/** Move to the trash. A customer in the trash hides; its data stays until deleted for good. */
	async trash(collection: string, id: string, scope: InvocationScope): Promise<Entry> {
		const at = this.locate(collection, id);
		const entry = stripRelated(await this.get(collection, at.id));
		await this.runBefore("entry:beforeDelete", { collection, entry, permanent: false, origin: scope.origin }, "entry", scope);
		const now = nowIso(this.rt.now);
		const trashed = await this.write(at, { values: {}, now, deletedAt: now });
		this.rt.db.transaction(() => this.rt.outbox.enqueue("entry:afterDelete", { collection, entry: trashed, permanent: false, origin: scope.origin }, scope));
		return trashed;
	}

	async restore(collection: string, id: string): Promise<Entry> {
		const at = this.locate(collection, id, { withDeleted: true });
		return this.write(at, { values: {}, now: nowIso(this.rt.now), deletedAt: null });
	}

	/** Gone for good. Deleting a customer empties its database. */
	async purge(collection: string, id: string, scope: InvocationScope): Promise<void> {
		const at = this.locate(collection, id, { withDeleted: true });
		const entry = stripRelated(await this.get(collection, at.id, { withDeleted: true }));
		await this.runBefore("entry:beforeDelete", { collection, entry, permanent: true, origin: scope.origin }, "entry", scope);
		if (at.def.scope === "customer") await this.call(at.id, { op: "purge" });
		else if (at.customerId) await this.call(at.customerId, { op: "delete", collection, id: at.id });
		else {
			this.rt.db.transaction(() => {
				this.table(at.def).delete(at.id);
				this.rt.files.dropEntry(at.id);
				this.indexSearch(collection, at.id, null);
			});
		}
		this.rt.db.transaction(() => this.rt.outbox.enqueue("entry:afterDelete", { collection, entry, permanent: true, origin: scope.origin }, scope));
	}

	/**
	 * Bring in customers with everything they own, many at a time: for moving
	 * from another system. Entries are validated like any other, but no hooks
	 * run, as for data that already happened elsewhere.
	 */
	async import(input: unknown, opts: { createdBy?: string | null } = {}): Promise<{ customers: number; entries: number; ids: string[] }> {
		const list = isRecord(input) && Array.isArray(input.customers) ? input.customers : null;
		if (!list || !list.length) throw validationError([{ path: "customers", message: "Send a list of customers" }]);
		if (list.length > MAX_IMPORT_CUSTOMERS) throw validationError([{ path: "customers", message: `At most ${MAX_IMPORT_CUSTOMERS} customers at a time` }]);
		const customersDef = this.rt.schema.require(CUSTOMERS);
		const now = nowIso(this.rt.now);
		let total = 0;
		const batches = list.map((item, i) => {
			const at = (path: string) => `customers.${i}.${path}`;
			if (!isRecord(item)) throw validationError([{ path: at(""), message: "Must be an object" }]);
			const prefix = (error: unknown, path: string) => {
				if (error instanceof CrmError && isRecord(error.details) && Array.isArray(error.details.issues)) {
					throw validationError((error.details.issues as Array<{ path: string; message: string }>).map((issue) => ({ path: at(`${path}${issue.path}`), message: issue.message })));
				}
				throw error;
			};
			const customerId = ulid(this.rt.now());
			const entries: Array<{ collection: string; id: string; values: Record<string, unknown> }> = [];
			const add = (def: CollectionDef, data: unknown, path: string, id: string) => {
				try {
					const values = validateData(def, data ?? {}, "create");
					const file = def.fields.find((f) => f.type === "file" && values[f.slug]);
					if (file) throw validationError([{ path: file.slug, message: "Add files once the entry is imported" }]);
					this.checkUnique(def, values, null);
					this.checkReferences(def, values);
					entries.push({ collection: def.slug, id, values });
				} catch (error) {
					prefix(error, path);
				}
			};
			add(customersDef, item.data, "data.", customerId);
			if (item.related !== undefined) {
				if (!isRecord(item.related)) throw validationError([{ path: at("related"), message: "Must be an object" }]);
				for (const [slug, children] of Object.entries(item.related)) {
					const def = this.rt.schema.get(slug);
					if (!def || def.scope !== "child") throw validationError([{ path: at(`related.${slug}`), message: "Not a collection that belongs to customers" }]);
					if (!Array.isArray(children)) throw validationError([{ path: at(`related.${slug}`), message: "Must be a list" }]);
					children.forEach((child, j) => add(def, isRecord(child) ? child.data : undefined, `related.${slug}.${j}.data.`, ulid(this.rt.now())));
				}
			}
			if (entries.length > MAX_IMPORT_ENTRIES) throw validationError([{ path: at("related"), message: `At most ${MAX_IMPORT_ENTRIES} entries per customer` }]);
			total += entries.length;
			return { customerId, entries };
		});
		if (total > MAX_IMPORT_TOTAL) throw validationError([{ path: "customers", message: `At most ${MAX_IMPORT_TOTAL} entries at a time` }]);
		await Promise.all(
			batches.map((b) => this.call<number>(b.customerId, { op: "import", entries: b.entries, createdBy: opts.createdBy ?? null, now })),
		);
		return { customers: batches.length, entries: total, ids: batches.map((b) => b.customerId) };
	}

	/** Rebuild the directory's copy of one customer from its database. */
	async reindex(customerId: string): Promise<number> {
		return this.call<number>(customerId, { op: "reindex" });
	}

	dashboard(): { counts: Record<string, number>; recent: EntryRef[] } {
		const defs = this.rt.schema.list();
		const counts: Record<string, number> = {};
		for (const def of defs) counts[def.slug] = this.table(def).count();
		const recent = defs
			.flatMap((def) => this.table(def).recent(10).map((row) => this.table(def).refOf(row)))
			.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
			.slice(0, 10);
		return { counts, recent };
	}
}

function stripRelated(entry: EntryWithRelated): Entry {
	const { related: _related, ...rest } = entry;
	return rest;
}

/** FTS snippets carry our <mark> tags around user text; escape everything else. */
function escapeSnippet(snippet: string): string {
	return snippet
		.split(/(<mark>|<\/mark>)/)
		.map((part) => (part === "<mark>" || part === "</mark>" ? part : part.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)))
		.join("");
}

