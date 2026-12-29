import { CrmError, one, q, type Row, type SqlDriver, type SqlValue } from "../db/driver.js";
import { isProjected, SYSTEM_COLUMNS, type CollectionDef, type FieldDef } from "../schema/types.js";
import { decodeCursor, encodeCursor, isRecord } from "../util.js";
import { decodeValue, encodeValue } from "./codec.js";

/**
 * - `customer`: `co_<slug>` in a customer's object, the truth for that
 *   customer. A handful of rows, so no secondary indexes, and created on
 *   first write: a customer with no invoices has no invoices table.
 * - `global`: `co_<slug>` in the directory, the truth for global collections.
 * - `projection`: `ix_<slug>` in the directory, the copy of every customer's
 *   rows that lists, filters and uniqueness checks read.
 */
export type TableMode = "customer" | "global" | "projection";

export interface Entry {
	id: string;
	collection: string;
	/** For customers, their own id; null for global collections. */
	customerId: string | null;
	title: string;
	data: Record<string, unknown>;
	version: number;
	createdBy: string | null;
	createdAt: string;
	updatedAt: string;
	deletedAt: string | null;
}

export interface EntryRef {
	id: string;
	collection: string;
	customerId: string | null;
	title: string;
	updatedAt: string;
}

export interface ListQuery {
	limit?: number;
	cursor?: string;
	/** A field slug, `createdAt` or `updatedAt`. */
	sort?: string;
	order?: string;
	/** Full-text query; needs the directory's search table. */
	q?: string;
	customerId?: string;
	trash?: boolean;
	/** Conditions on indexed fields: an object, or its JSON. */
	filter?: unknown;
}

export interface ListResult {
	rows: Row[];
	total: number;
	nextCursor?: string;
}

export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 100;

const SYSTEM_SORT: Record<string, string> = { createdAt: "created_at", updatedAt: "updated_at" };

/** Turn free text into an FTS5 query that cannot inject syntax: each word, quoted, as a prefix. */
export function ftsQuery(text: string): string | null {
	const words = text
		.split(/\s+/)
		.map((w) => w.replaceAll('"', "").trim())
		.filter(Boolean)
		.slice(0, 12);
	return words.length ? words.map((w) => `"${w}"*`).join(" ") : null;
}

function longIdentifier(name: string): string {
	if (!/^[a-z][a-z0-9_]{0,190}$/.test(name)) throw new CrmError("INVALID_IDENTIFIER", `Invalid identifier "${name}"`);
	return `"${name}"`;
}

const sqlType = (f: FieldDef) => (f.columnType === "JSON" ? "TEXT" : f.columnType);

const SYSTEM_DDL: Record<(typeof SYSTEM_COLUMNS)[number], string> = {
	id: "id TEXT PRIMARY KEY",
	customer_id: "customer_id TEXT",
	created_by: "created_by TEXT",
	created_at: "created_at TEXT NOT NULL",
	updated_at: "updated_at TEXT NOT NULL",
	deleted_at: "deleted_at TEXT",
	version: "version INTEGER NOT NULL DEFAULT 1",
};

export class EntryTable {
	readonly name: string;
	readonly columns: FieldDef[];
	private readonly byColumn: Map<string, FieldDef>;
	private present: boolean | null = null;

	constructor(
		private readonly db: SqlDriver,
		readonly def: CollectionDef,
		readonly mode: TableMode,
	) {
		this.name = EntryTable.tableName(def.slug, mode);
		this.columns = mode === "projection" ? def.fields.filter(isProjected) : def.fields;
		this.byColumn = new Map(this.columns.map((f) => [f.slug, f]));
	}

	static tableName(slug: string, mode: TableMode): string {
		return `${mode === "projection" ? "ix" : "co"}_${slug}`;
	}

	/**
	 * Make the database's tables match the schema: add and drop columns,
	 * drop tables of collections that are gone, and create the missing ones
	 * (except in customers' objects, where tables appear on first write).
	 * Column types never change in place; the registry refuses that.
	 */
	static sync(db: SqlDriver, collections: CollectionDef[], mode: TableMode): void {
		const prefix = mode === "projection" ? "ix_" : "co_";
		const wanted = new Map(collections.map((def) => [EntryTable.tableName(def.slug, mode), new EntryTable(db, def, mode)]));
		const existing = db
			.all(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE ?`, [`${prefix}%`])
			.map((r) => String(r.name));
		db.transaction(() => {
			for (const name of existing) {
				if (!wanted.has(name)) db.run(`DROP TABLE ${q(name)}`);
			}
			for (const table of wanted.values()) {
				if (existing.includes(table.name)) table.alter();
				else if (mode !== "customer") table.create();
			}
		});
	}

	/** Remove a deleted collection's table, or one deleted field's column, from a customer's object. */
	static drop(db: SqlDriver, collection: string, field: string | null): void {
		const name = EntryTable.tableName(collection, "customer");
		if (!one(db, `SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?`, [name])) return;
		if (field === null) db.run(`DROP TABLE ${q(name)}`);
		else if (db.all(`PRAGMA table_info(${q(name)})`).some((r) => r.name === field)) db.run(`ALTER TABLE ${q(name)} DROP COLUMN ${q(field)}`);
	}

	exists(): boolean {
		if (this.present === null) {
			this.present = one(this.db, `SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?`, [this.name]) !== null;
		}
		return this.present;
	}

	/** Create the table if it is missing. Customers' objects call this before writing. */
	ensure(): void {
		if (!this.exists()) this.create();
	}

	private create(): void {
		const cols = [...SYSTEM_COLUMNS.map((c) => SYSTEM_DDL[c]), ...this.columns.map((f) => `${q(f.slug)} ${sqlType(f)}`)];
		// A customer's tables are tiny; without a rowid the primary key is the table, one b-tree instead of two.
		this.db.run(`CREATE TABLE ${q(this.name)} (${cols.join(", ")})${this.mode === "customer" ? " WITHOUT ROWID" : ""}`);
		this.present = true;
		this.index();
	}

	private alter(): void {
		const t = q(this.name);
		const present = new Set(this.db.all(`PRAGMA table_info(${t})`).map((r) => String(r.name)));
		const keep = new Set<string>([...SYSTEM_COLUMNS, ...this.columns.map((f) => f.slug)]);
		for (const column of present) {
			if (keep.has(column)) continue;
			for (const ix of this.db.all(`PRAGMA index_list(${t})`)) {
				const name = String(ix.name);
				if (name.startsWith("sqlite_")) continue;
				const cols = this.db.all(`PRAGMA index_info(${longIdentifier(name)})`).map((r) => String(r.name));
				if (cols.includes(column)) this.db.run(`DROP INDEX ${longIdentifier(name)}`);
			}
			this.db.run(`ALTER TABLE ${t} DROP COLUMN ${q(column)}`);
		}
		for (const c of SYSTEM_COLUMNS) {
			// Added system columns are nullable; NOT NULL needs a default on ALTER.
			if (!present.has(c)) this.db.run(`ALTER TABLE ${t} ADD COLUMN ${q(c)} ${c === "version" ? "INTEGER NOT NULL DEFAULT 1" : "TEXT"}`);
		}
		for (const f of this.columns) {
			if (!present.has(f.slug)) this.db.run(`ALTER TABLE ${t} ADD COLUMN ${q(f.slug)} ${sqlType(f)}`);
		}
		this.present = true;
		this.index();
	}

	/** The directory's tables answer lists over every customer; index what they sort and filter on, and the references timelines follow. */
	private index(): void {
		if (this.mode === "customer") return;
		const t = q(this.name);
		const wanted = new Set(["customer_id", "updated_at", "created_at", ...this.columns.filter((f) => f.indexed || f.unique || f.type === "reference").map((f) => f.slug)]);
		if (this.def.titleField && this.byColumn.has(this.def.titleField)) wanted.add(this.def.titleField);
		for (const ix of this.db.all(`PRAGMA index_list(${t})`)) {
			const name = String(ix.name);
			if (name.startsWith(`${this.name}__`) && !wanted.has(name.slice(this.name.length + 2))) this.db.run(`DROP INDEX ${longIdentifier(name)}`);
		}
		for (const column of wanted) {
			this.db.run(`CREATE INDEX IF NOT EXISTS ${longIdentifier(`${this.name}__${column}`)} ON ${t} (${q(column)})`);
		}
	}

	field(slug: string): FieldDef | undefined {
		return this.byColumn.get(slug);
	}

	// ── Rows ──

	getRow(id: string, opts: { withDeleted?: boolean } = {}): Row | null {
		if (!this.exists()) return null;
		const row = one(this.db, `SELECT * FROM ${q(this.name)} WHERE id = ?`, [id]);
		if (!row || (!opts.withDeleted && row.deleted_at !== null)) return null;
		return row;
	}

	encodeData(values: Record<string, unknown>): Record<string, SqlValue> {
		const out: Record<string, SqlValue> = {};
		for (const [slug, value] of Object.entries(values)) {
			const field = this.byColumn.get(slug);
			if (field) out[slug] = encodeValue(field, value);
		}
		return out;
	}

	insert(row: Record<string, SqlValue>): void {
		this.ensure();
		const cols = Object.keys(row).filter((c) => c === "id" || SYSTEM_COLUMNS.includes(c as never) || this.byColumn.has(c));
		this.db.run(
			`INSERT INTO ${q(this.name)} (${cols.map(q).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
			cols.map((c) => row[c] ?? null),
		);
	}

	update(id: string, set: Record<string, SqlValue>): void {
		const cols = Object.keys(set);
		if (!cols.length) return;
		this.db.run(`UPDATE ${q(this.name)} SET ${cols.map((c) => `${q(c)} = ?`).join(", ")} WHERE id = ?`, [...cols.map((c) => set[c]!), id]);
	}

	/** Write the directory's copy unless it already holds a newer version. */
	upsert(row: Record<string, SqlValue>): void {
		const cols = Object.keys(row).filter((c) => SYSTEM_COLUMNS.includes(c as never) || this.byColumn.has(c));
		const updates = cols.filter((c) => c !== "id");
		this.db.run(
			`INSERT INTO ${q(this.name)} (${cols.map(q).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})
			 ON CONFLICT (id) DO UPDATE SET ${updates.map((c) => `${q(c)} = excluded.${q(c)}`).join(", ")}
			 WHERE excluded.version >= ${q(this.name)}.version`,
			cols.map((c) => row[c] ?? null),
		);
	}

	delete(id: string): boolean {
		if (!this.exists()) return false;
		return this.db.run(`DELETE FROM ${q(this.name)} WHERE id = ?`, [id]).changes > 0;
	}

	all(): Row[] {
		return this.exists() ? this.db.all(`SELECT * FROM ${q(this.name)}`) : [];
	}

	/** The columns of a full row that the directory keeps. */
	static projectionOf(def: CollectionDef, row: Row): Record<string, SqlValue> {
		const out: Record<string, SqlValue> = {};
		for (const c of SYSTEM_COLUMNS) out[c] = row[c] ?? null;
		for (const f of def.fields) if (isProjected(f)) out[f.slug] = row[f.slug] ?? null;
		return out;
	}

	titleOf(row: Row): string {
		const field = this.def.titleField;
		const value = field ? row[field] : null;
		return value == null || value === "" ? String(row.id) : String(value);
	}

	toEntry(row: Row): Entry {
		const data: Record<string, unknown> = {};
		for (const f of this.columns) data[f.slug] = decodeValue(f, row[f.slug]);
		return {
			id: String(row.id),
			collection: this.def.slug,
			customerId: row.customer_id == null ? null : String(row.customer_id),
			title: this.titleOf(row),
			data,
			version: Number(row.version),
			createdBy: row.created_by == null ? null : String(row.created_by),
			createdAt: String(row.created_at),
			updatedAt: String(row.updated_at),
			deletedAt: row.deleted_at == null ? null : String(row.deleted_at),
		};
	}

	refOf(row: Row): EntryRef {
		return {
			id: String(row.id),
			collection: this.def.slug,
			customerId: row.customer_id == null ? null : String(row.customer_id),
			title: this.titleOf(row),
			updatedAt: String(row.updated_at),
		};
	}

	// ── Lists ──

	private sortColumn(sort: string | undefined): string {
		if (!sort) return "updated_at";
		if (SYSTEM_SORT[sort]) return SYSTEM_SORT[sort]!;
		if (this.byColumn.has(sort)) return sort;
		throw new CrmError("VALIDATION_ERROR", `Cannot sort by "${sort}"`, 400, { issues: [{ path: "sort", message: "Unknown field" }] });
	}

	private filterSql(filter: unknown, where: string[], params: SqlValue[]): void {
		let parsed = filter;
		if (typeof parsed === "string") {
			try {
				parsed = JSON.parse(parsed);
			} catch {
				throw new CrmError("VALIDATION_ERROR", "filter must be JSON", 400, { issues: [{ path: "filter", message: "Not JSON" }] });
			}
		}
		if (!isRecord(parsed)) return;
		for (const [slug, condition] of Object.entries(parsed).slice(0, 20)) {
			const field = this.byColumn.get(slug);
			if (!field) throw new CrmError("VALIDATION_ERROR", `Cannot filter by "${slug}"`, 400, { issues: [{ path: "filter", message: `Unknown field ${slug}` }] });
			const col = q(slug);
			const enc = (v: unknown) => encodeValue(field, v);
			if (isRecord(condition)) {
				if (Array.isArray(condition.in)) {
					const values = condition.in.slice(0, 100);
					if (!values.length) {
						where.push("0");
						continue;
					}
					where.push(`${col} IN (${values.map(() => "?").join(", ")})`);
					params.push(...values.map(enc));
				}
				for (const [op, sql] of [
					["gt", ">"],
					["gte", ">="],
					["lt", "<"],
					["lte", "<="],
				] as const) {
					if (condition[op] !== undefined) {
						where.push(`${col} ${sql} ?`);
						params.push(enc(condition[op]));
					}
				}
			} else if (condition === null) {
				where.push(`${col} IS NULL`);
			} else {
				where.push(`${col} = ?`);
				params.push(enc(condition));
			}
		}
	}

	list(query: ListQuery): ListResult {
		if (!this.exists()) return { rows: [], total: 0 };
		const limit = Math.min(Math.max(Number(query.limit) || DEFAULT_LIMIT, 1), MAX_LIMIT);
		const where: string[] = [query.trash ? "deleted_at IS NOT NULL" : "deleted_at IS NULL"];
		const params: SqlValue[] = [];
		if (query.customerId) {
			where.push("customer_id = ?");
			params.push(query.customerId);
		}
		if (query.q) {
			const match = ftsQuery(query.q);
			if (!match) return { rows: [], total: 0 };
			where.push(`id IN (SELECT id FROM _crm_search WHERE _crm_search MATCH ? AND collection = ?)`);
			params.push(match, this.def.slug);
		}
		if (query.filter) this.filterSql(query.filter, where, params);

		let offset = 0;
		if (query.cursor) {
			const decoded = decodeCursor<{ o: number }>(query.cursor);
			if (!decoded || !Number.isInteger(decoded.o) || decoded.o < 0) throw new CrmError("INVALID_CURSOR", "Invalid cursor");
			offset = decoded.o;
		}

		const column = q(this.sortColumn(query.sort));
		const direction = query.order === "asc" ? "ASC" : "DESC";
		const clause = where.join(" AND ");
		const total = Number(one(this.db, `SELECT COUNT(*) AS n FROM ${q(this.name)} WHERE ${clause}`, params)?.n ?? 0);
		const rows = this.db.all(
			`SELECT * FROM ${q(this.name)} WHERE ${clause} ORDER BY ${column} ${direction} NULLS LAST, id ${direction} LIMIT ? OFFSET ?`,
			[...params, limit, offset],
		);
		const next = offset + rows.length;
		return { rows, total, ...(next < total ? { nextCursor: encodeCursor({ o: next }) } : {}) };
	}

	/**
	 * The entries that lead to one entry, latest first, and how many there
	 * are; `undated` gives those with none of the dates instead. `steps` are
	 * the columns to follow, each but the first in the table of the entry in between.
	 */
	leadingTo(id: string, steps: Array<{ table: EntryTable; column: string }>, dates: string[], opts: { limit: number; undated?: boolean }): { rows: Row[]; total: number } {
		if (steps.some((s) => !s.table.exists())) return { rows: [], total: 0 };
		const match = steps.reduceRight((inner, s, i) => {
			const own = `${q(s.column)} ${inner}`;
			return i === 0 ? own : `IN (SELECT id FROM ${q(s.table.name)} WHERE deleted_at IS NULL AND ${own})`;
		}, "= ?");
		const at = dates.length > 1 ? `COALESCE(${dates.map((d) => `NULLIF(${q(d)}, '')`).join(", ")})` : `NULLIF(${q(dates[0]!)}, '')`;
		const from = `FROM ${q(this.name)} WHERE deleted_at IS NULL AND ${match} AND ${at} IS ${opts.undated ? "NULL" : "NOT NULL"}`;
		return {
			rows: this.db.all(`SELECT * ${from} ORDER BY ${opts.undated ? "updated_at" : at} DESC, id DESC LIMIT ?`, [id, opts.limit]),
			total: Number(one(this.db, `SELECT COUNT(*) AS n ${from}`, [id])?.n ?? 0),
		};
	}

	count(): number {
		if (!this.exists()) return 0;
		return Number(one(this.db, `SELECT COUNT(*) AS n FROM ${q(this.name)} WHERE deleted_at IS NULL`)?.n ?? 0);
	}

	recent(limit: number): Row[] {
		if (!this.exists()) return [];
		return this.db.all(`SELECT * FROM ${q(this.name)} WHERE deleted_at IS NULL ORDER BY updated_at DESC LIMIT ?`, [limit]);
	}
}
