import { CrmError, one, type Row, type SqlDriver, type SqlValue } from "../db/driver.js";
import { CUSTOMER_MIGRATIONS, migrate } from "../db/migrations.js";
import { searchText } from "../entries/codec.js";
import { EntryTable, type Entry } from "../entries/table.js";
import { CUSTOMERS, livesInCustomer, type CollectionDef, type SchemaSnapshot } from "../schema/types.js";
import { parseJson } from "../util.js";

/** A change the directory must mirror. */
export type IndexOp =
	| { kind: "upsert"; collection: string; row: Record<string, SqlValue>; search: { title: string; body: string } }
	/** `moved`: it lives on with another customer. */
	| { kind: "delete"; collection: string; id: string; customerId: string; moved?: boolean }
	| { kind: "purge"; customerId: string };

export type Related = Record<string, { items: Entry[]; total: number }>;

export type CustomerOp =
	| { op: "get"; collection: string; id: string; withDeleted?: boolean; related?: boolean }
	| { op: "getRow"; collection: string; id: string }
	| { op: "create"; collection: string; id: string; values: Record<string, unknown>; createdBy: string | null; now: string }
	| { op: "insertRow"; collection: string; row: Row }
	| {
			op: "update";
			collection: string;
			id: string;
			values: Record<string, unknown>;
			now: string;
			/** Set to move to the trash, null to restore. */
			deletedAt?: string | null;
			expectedVersion?: number;
	  }
	| { op: "delete"; collection: string; id: string; moved?: boolean }
	/** A new customer and everything it owns, in one transaction. */
	| { op: "import"; entries: Array<{ collection: string; id: string; values: Record<string, unknown> }>; createdBy: string | null; now: string }
	| { op: "purge" }
	| { op: "reindex" };

export interface CustomerRequest {
	customerId: string;
	schemaVersion: number;
	/** Sent after the object answered `stale`. */
	snapshot?: SchemaSnapshot;
	op: CustomerOp;
}

export type CustomerResponse =
	| { stale: true }
	| { stale?: false; result: unknown; ops: IndexOp[] }
	| { stale?: false; error: { code: string; message: string; status: number; details?: unknown } };

/** How many entries of each collection a customer's page shows before "see all". */
export const RELATED_PAGE = 20;

/**
 * One customer's data: the customer entry and everything that belongs to it,
 * in typed tables. It knows nothing about users, plugins or hooks; the
 * directory decides what may be written and sends normalised values.
 *
 * The schema lives in memory only. Kept on disk it would cost every one of
 * millions of customers a copy; instead an object that wakes up answers
 * `stale` once and the directory sends it.
 */
export class CustomerRuntime {
	private snapshot: SchemaSnapshot | null = null;
	private tables = new Map<string, EntryTable>();

	constructor(private readonly db: SqlDriver) {
		migrate(db, CUSTOMER_MIGRATIONS);
	}

	exec(request: CustomerRequest): CustomerResponse {
		if (request.snapshot) this.applySchema(request.snapshot);
		if (!this.snapshot || this.snapshot.version !== request.schemaVersion) return { stale: true };
		const ops: IndexOp[] = [];
		try {
			this.claim(request.customerId);
			const result = this.db.transaction(() => this.run(request.op, ops));
			return { result, ops };
		} catch (error) {
			// RPC keeps only an error's message; send the code and status as data.
			if (error instanceof CrmError) return { error: { code: error.code, message: error.message, status: error.status, details: error.details } };
			throw error;
		}
	}

	/** Directory updates not yet confirmed, oldest first. */
	pendingOps(limit = 500): { seq: number; ops: IndexOp[] } {
		const rows = this.db.all(`SELECT seq, op FROM _crm_index_outbox ORDER BY seq LIMIT ?`, [limit]);
		return {
			seq: rows.length ? Number(rows[rows.length - 1]!.seq) : 0,
			ops: rows.map((r) => parseJson<IndexOp>(r.op, { kind: "purge", customerId: "" })),
		};
	}

	confirmOps(upToSeq: number): void {
		this.db.run(`DELETE FROM _crm_index_outbox WHERE seq <= ?`, [upToSeq]);
	}

	hasPendingOps(): boolean {
		return one(this.db, `SELECT 1 AS x FROM _crm_index_outbox LIMIT 1`) !== null;
	}

	/** Deleted for good. Once the directory confirms, the host can drop the whole database. */
	isPurged(): boolean {
		return one(this.db, `SELECT 1 AS x FROM _crm_meta WHERE key = 'purged'`) !== null;
	}

	customerId(): string | null {
		const row = one(this.db, `SELECT value FROM _crm_meta WHERE key = 'customer_id'`);
		return row ? String(row.value) : null;
	}

	// ── Schema ──

	private applySchema(snapshot: SchemaSnapshot): void {
		if (this.snapshot && this.snapshot.version >= snapshot.version) return;
		const stored = Number(one(this.db, `SELECT value FROM _crm_meta WHERE key = 'schema_version'`)?.value ?? 0);
		if (stored < snapshot.version) {
			this.db.transaction(() => {
				for (const d of snapshot.dropped) if (d.version > stored) EntryTable.drop(this.db, d.collection, d.field);
				EntryTable.sync(this.db, snapshot.collections.filter(livesInCustomer), "customer");
				this.db.run(
					`INSERT INTO _crm_meta (key, value) VALUES ('schema_version', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
					[String(snapshot.version)],
				);
			});
		}
		this.snapshot = snapshot;
		this.tables.clear();
	}

	private claim(customerId: string): void {
		const owner = this.customerId();
		if (owner === null) {
			this.db.run(`INSERT INTO _crm_meta (key, value) VALUES ('customer_id', ?)`, [customerId]);
		} else if (owner !== customerId) {
			// The edge derives the object from the id; a mismatch is a routing bug, never data to mix.
			throw new CrmError("WRONG_CUSTOMER", "This object belongs to another customer", 500);
		}
	}

	private collections(): CollectionDef[] {
		return this.snapshot!.collections.filter(livesInCustomer);
	}

	private table(slug: string): EntryTable {
		let table = this.tables.get(slug);
		if (!table) {
			const def = this.collections().find((c) => c.slug === slug);
			if (!def) throw new CrmError("COLLECTION_NOT_FOUND", `No collection "${slug}"`, 404);
			table = new EntryTable(this.db, def, "customer");
			this.tables.set(slug, table);
		}
		return table;
	}

	// ── Operations ──

	private run(op: CustomerOp, ops: IndexOp[]): unknown {
		switch (op.op) {
			case "get": {
				const table = this.table(op.collection);
				const row = table.getRow(op.id, { withDeleted: op.withDeleted });
				if (!row) return null;
				const entry = table.toEntry(row);
				return op.related ? { ...entry, related: this.related(table.def) } : entry;
			}
			case "getRow":
				return this.table(op.collection).getRow(op.id, { withDeleted: true });
			case "create": {
				const table = this.table(op.collection);
				const customerId = this.customerId()!;
				if (op.collection !== CUSTOMERS && !this.table(CUSTOMERS).getRow(customerId)) {
					throw new CrmError("NOT_FOUND", "No such customer", 404);
				}
				if (table.getRow(op.id, { withDeleted: true })) throw new CrmError("CONFLICT", "An entry with that id exists", 409);
				table.insert({
					...table.encodeData(op.values),
					id: op.id,
					customer_id: customerId,
					created_by: op.createdBy,
					created_at: op.now,
					updated_at: op.now,
					deleted_at: null,
					version: 1,
				});
				return this.written(table, op.id, ops);
			}
			case "insertRow": {
				const table = this.table(op.collection);
				const row: Record<string, SqlValue> = { ...op.row, customer_id: this.customerId()!, version: Number(op.row.version) + 1 };
				table.delete(String(row.id));
				table.insert(row);
				return this.written(table, String(row.id), ops);
			}
			case "update": {
				const table = this.table(op.collection);
				const current = table.getRow(op.id, { withDeleted: true });
				if (!current) throw new CrmError("NOT_FOUND", "Entry not found", 404);
				if (op.expectedVersion !== undefined && Number(current.version) !== op.expectedVersion) {
					throw new CrmError("CONFLICT", "This entry was changed elsewhere. Reload to see the latest version.", 409);
				}
				const set: Record<string, SqlValue> = { ...table.encodeData(op.values), updated_at: op.now, version: Number(current.version) + 1 };
				if (op.deletedAt !== undefined) set.deleted_at = op.deletedAt;
				table.update(op.id, set);
				return this.written(table, op.id, ops);
			}
			case "import": {
				const customerId = this.customerId()!;
				if (this.table(CUSTOMERS).getRow(customerId, { withDeleted: true })) throw new CrmError("CONFLICT", "This customer exists", 409);
				for (const entry of op.entries) {
					const table = this.table(entry.collection);
					table.insert({
						...table.encodeData(entry.values),
						id: entry.id,
						customer_id: customerId,
						created_by: op.createdBy,
						created_at: op.now,
						updated_at: op.now,
						deleted_at: null,
						version: 1,
					});
					this.written(table, entry.id, ops);
				}
				return op.entries.length;
			}
			case "delete": {
				if (op.collection === CUSTOMERS) throw new CrmError("VALIDATION_ERROR", "Purge the customer instead");
				const deleted = this.table(op.collection).delete(op.id);
				if (deleted) this.queue(ops, { kind: "delete", collection: op.collection, id: op.id, customerId: this.customerId()!, ...(op.moved && { moved: true }) });
				return deleted;
			}
			case "purge": {
				const customerId = this.customerId()!;
				for (const def of this.collections()) {
					const table = this.table(def.slug);
					if (table.exists()) this.db.run(`DROP TABLE "${table.name}"`);
				}
				this.tables.clear();
				this.db.run(`DELETE FROM _crm_index_outbox`);
				this.db.run(`INSERT INTO _crm_meta (key, value) VALUES ('purged', '1') ON CONFLICT (key) DO UPDATE SET value = excluded.value`);
				this.queue(ops, { kind: "purge", customerId });
				return true;
			}
			case "reindex": {
				for (const def of this.collections()) {
					const table = this.table(def.slug);
					for (const row of table.all()) ops.push(this.upsertOp(table, row));
				}
				return ops.length;
			}
		}
	}

	private written(table: EntryTable, id: string, ops: IndexOp[]): Entry {
		const row = table.getRow(id, { withDeleted: true })!;
		this.queue(ops, this.upsertOp(table, row));
		return table.toEntry(row);
	}

	private upsertOp(table: EntryTable, row: Row): IndexOp {
		return {
			kind: "upsert",
			collection: table.def.slug,
			row: EntryTable.projectionOf(table.def, row),
			search: row.deleted_at == null ? searchText(table.def, table.toEntry(row).data) : { title: "", body: "" },
		};
	}

	private queue(ops: IndexOp[], op: IndexOp): void {
		ops.push(op);
		this.db.run(`INSERT INTO _crm_index_outbox (op, created_at) VALUES (?, ?)`, [JSON.stringify(op), Date.now()]);
	}

	/** A customer's first page of each collection it owns; a child entry's customer. */
	private related(def: CollectionDef): Related {
		const out: Related = {};
		if (def.slug === CUSTOMERS) {
			for (const child of this.collections().filter((c) => c.scope === "child")) {
				const table = this.table(child.slug);
				const page = table.list({ limit: RELATED_PAGE, sort: "updatedAt", order: "desc" });
				out[child.slug] = { items: page.rows.map((r) => table.toEntry(r)), total: page.total };
			}
		} else {
			const customers = this.table(CUSTOMERS);
			const customer = customers.getRow(this.customerId()!, { withDeleted: true });
			out[CUSTOMERS] = { items: customer ? [customers.toEntry(customer)] : [], total: customer ? 1 : 0 };
		}
		return out;
	}
}
