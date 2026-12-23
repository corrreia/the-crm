import { CrmError, one, type SqlDriver, type SqlValue } from "../db/driver.js";
import { decodeCursor, encodeCursor, isRecord, nowIso, parseJson } from "../util.js";
import { isSealed, type SecretBox } from "./secrets.js";
import type { KVAccess, PluginManifest, SettingsAccess, StorageCollection, StorageCollectionConfig, StorageWhere } from "./types.js";

const MAX_VALUE_BYTES = 512 * 1024;

function fnv(text: string): string {
	let h = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		h ^= text.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	return (h >>> 0).toString(16).padStart(8, "0");
}

function serialize(value: unknown, what: string): string {
	const text = JSON.stringify(value ?? null);
	if (text.length > MAX_VALUE_BYTES) throw new CrmError("VALUE_TOO_LARGE", `${what} exceeds ${MAX_VALUE_BYTES} bytes`, 413);
	return text;
}

/** Every index a plugin's storage declares: its name, and how to create it. */
function storageIndexes(manifest: PluginManifest): Map<string, string> {
	const out = new Map<string, string>();
	for (const [collection, config] of Object.entries(manifest.storage)) {
		const add = (index: string | string[], unique: boolean) => {
			const fields = [index].flat();
			// The first plugins' single-field indexes have hashed names; the rest spell theirs out, so two can't collide.
			const name =
				fields.length === 1 && !unique ? `ps_${fnv(`${manifest.id}/${collection}/${fields[0]}`)}` : `ps_${manifest.id}/${collection}/${unique ? "unique:" : ""}${fields.join(",")}`;
			// id/collection/field passed validateManifest's strict patterns, so
			// they are safe as SQL literals inside the partial-index predicate.
			out.set(
				name,
				`CREATE ${unique ? "UNIQUE " : ""}INDEX IF NOT EXISTS "${name}" ON _crm_plugin_storage (${fields.map((f) => `json_extract(data, '$.${f}')`).join(", ")})
				 WHERE plugin_id = '${manifest.id}' AND collection = '${collection}'`,
			);
		};
		for (const index of config.indexes ?? []) add(index, false);
		for (const index of config.uniqueIndexes ?? []) add(index, true);
	}
	return out;
}

const isUniqueError = (error: unknown) => String(error instanceof Error ? error.message : error).includes("UNIQUE constraint failed");

/** Bring the indexes in line with the manifest, dropping those only `previous` had. */
export function syncStorageIndexes(db: SqlDriver, manifest: PluginManifest, previous?: PluginManifest | null): void {
	const wanted = storageIndexes(manifest);
	if (previous) for (const name of storageIndexes(previous).keys()) if (!wanted.has(name)) db.run(`DROP INDEX IF EXISTS "${name}"`);
	for (const sql of wanted.values()) {
		try {
			db.run(sql);
		} catch (error) {
			if (!isUniqueError(error)) throw error;
			throw new CrmError("UNIQUE_CONFLICT", `"${manifest.id}" now needs unique values where its stored data repeats some`, 409);
		}
	}
}

export function dropPluginData(db: SqlDriver, manifest: PluginManifest): void {
	for (const name of storageIndexes(manifest).keys()) db.run(`DROP INDEX IF EXISTS "${name}"`);
	db.run(`DELETE FROM _crm_plugin_storage WHERE plugin_id = ?`, [manifest.id]);
	db.run(`DELETE FROM _crm_plugin_kv WHERE plugin_id = ?`, [manifest.id]);
	db.run(`DELETE FROM _crm_cron WHERE plugin_id = ?`, [manifest.id]);
}

export function createStorageCollection(
	db: SqlDriver,
	pluginId: string,
	collection: string,
	config: StorageCollectionConfig,
): StorageCollection {
	const queryable = new Set([...(config.indexes ?? []).flat(), ...(config.uniqueIndexes ?? []).flat(), "id", "createdAt", "updatedAt"]);
	const expr = (field: string): string => {
		if (!queryable.has(field)) {
			throw new CrmError("FIELD_NOT_INDEXED", `"${field}" is not an index of storage collection "${collection}"`, 400);
		}
		if (field === "id") return "id";
		if (field === "createdAt") return "created_at";
		if (field === "updatedAt") return "updated_at";
		return `json_extract(data, '$.${field}')`;
	};
	const whereSql = (where: StorageWhere | undefined, params: SqlValue[]): string => {
		const clauses = [`plugin_id = ?`, `collection = ?`];
		params.push(pluginId, collection);
		for (const [field, cond] of Object.entries(where ?? {})) {
			const e = expr(field);
			if (cond === null) clauses.push(`${e} IS NULL`);
			else if (typeof cond !== "object") {
				clauses.push(`${e} = ?`);
				params.push(typeof cond === "boolean" ? (cond ? 1 : 0) : cond);
			} else if ("in" in cond) {
				clauses.push(cond.in.length ? `${e} IN (${cond.in.map(() => "?").join(",")})` : "0");
				params.push(...cond.in);
			} else {
				for (const [op, sym] of [["gt", ">"], ["gte", ">="], ["lt", "<"], ["lte", "<="]] as const) {
					const v = cond[op];
					if (v !== undefined) {
						clauses.push(`${e} ${sym} ?`);
						params.push(v);
					}
				}
			}
		}
		return clauses.join(" AND ");
	};

	return {
		async get(id) {
			const row = one(db, `SELECT data FROM _crm_plugin_storage WHERE plugin_id = ? AND collection = ? AND id = ?`, [pluginId, collection, id]);
			return row ? parseJson(row.data, null) : null;
		},
		async put(id, data) {
			if (typeof id !== "string" || !id || id.length > 200) throw new CrmError("INVALID_ID", "Storage ids are 1–200 characters");
			if (!isRecord(data)) throw new CrmError("INVALID_VALUE", "Storage values must be objects");
			const now = nowIso();
			const value = serialize(data, "Value");
			try {
				db.run(
					`INSERT INTO _crm_plugin_storage (plugin_id, collection, id, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
					 ON CONFLICT (plugin_id, collection, id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
					[pluginId, collection, id, value, now, now],
				);
			} catch (error) {
				if (!isUniqueError(error)) throw error;
				throw new CrmError("UNIQUE_CONFLICT", `Another item of "${collection}" has the same value in a unique index`, 409);
			}
		},
		async delete(id) {
			return db.run(`DELETE FROM _crm_plugin_storage WHERE plugin_id = ? AND collection = ? AND id = ?`, [pluginId, collection, id]).changes > 0;
		},
		async query(opts = {}) {
			const params: SqlValue[] = [];
			let where = whereSql(opts.where, params);
			const sortField = opts.orderBy?.field ?? "createdAt";
			const sortExpr = expr(sortField);
			const dir = opts.orderBy ? (opts.orderBy.direction === "desc" ? "DESC" : "ASC") : "DESC";
			const limit = Math.min(Math.max(opts.limit ?? 50, 1), 100);
			const cursor = decodeCursor<[SqlValue, string]>(opts.cursor);
			if (cursor) {
				const cmp = dir === "ASC" ? ">" : "<";
				where += ` AND (${sortExpr} ${cmp} ? OR (${sortExpr} = ? AND id ${cmp} ?))`;
				params.push(cursor[0], cursor[0], cursor[1]);
			}
			const rows = db.all(
				`SELECT id, data, ${sortExpr} AS sort_key FROM _crm_plugin_storage WHERE ${where} ORDER BY ${sortExpr} ${dir}, id ${dir} LIMIT ?`,
				[...params, limit + 1],
			);
			const page = rows.slice(0, limit);
			const last = page.at(-1);
			return {
				items: page.map((r) => ({ id: String(r.id), data: parseJson<Record<string, unknown>>(r.data, {}) })),
				hasMore: rows.length > limit,
				cursor: rows.length > limit && last ? encodeCursor([last.sort_key ?? null, String(last.id)]) : undefined,
			};
		},
		async count(where) {
			const params: SqlValue[] = [];
			return Number(one(db, `SELECT COUNT(*) AS n FROM _crm_plugin_storage WHERE ${whereSql(where, params)}`, params)?.n ?? 0);
		},
	};
}

export function createKV(db: SqlDriver, pluginId: string, prefix = ""): KVAccess {
	const k = (key: string) => {
		if (typeof key !== "string" || !key || key.length > 256) throw new CrmError("INVALID_KEY", "KV keys are 1–256 characters");
		// "$" keys are the host's (settings live under "$settings:").
		if (!prefix && key.startsWith("$")) throw new CrmError("INVALID_KEY", 'KV keys cannot start with "$"');
		return prefix + key;
	};
	return {
		async get(key) {
			const row = one(db, `SELECT value FROM _crm_plugin_kv WHERE plugin_id = ? AND key = ?`, [pluginId, k(key)]);
			return row ? parseJson(row.value, null) : null;
		},
		async set(key, value) {
			db.run(
				`INSERT INTO _crm_plugin_kv (plugin_id, key, value) VALUES (?, ?, ?)
				 ON CONFLICT (plugin_id, key) DO UPDATE SET value = excluded.value, revision = revision + 1`,
				[pluginId, k(key), serialize(value, "KV value")],
			);
		},
		async delete(key) {
			return db.run(`DELETE FROM _crm_plugin_kv WHERE plugin_id = ? AND key = ?`, [pluginId, k(key)]).changes > 0;
		},
		async list(listPrefix = "") {
			const rows = db.all(
				`SELECT key, value FROM _crm_plugin_kv WHERE plugin_id = ? AND key >= ? AND key < ? ORDER BY key LIMIT 1000`,
				[pluginId, prefix + listPrefix, `${prefix + listPrefix}\uffff`],
			);
			return rows
				.filter((r) => prefix || !String(r.key).startsWith("$"))
				.map((r) => ({ key: String(r.key).slice(prefix.length), value: parseJson(r.value, null) }));
		},
	};
}

export interface HostSettings extends SettingsAccess {
	/** For the app: which secrets are set, without opening any, so one that can't be read can still be replaced. */
	overview(): Promise<{ values: Record<string, unknown>; secretsSet: Record<string, boolean> }>;
}

/** Settings are KV entries under a reserved prefix, checked against the manifest's schema. Secrets are stored sealed. */
export function createSettings(db: SqlDriver, manifest: PluginManifest, secrets: SecretBox): HostSettings {
	const kv = createKV(db, manifest.id, "$settings:");
	const open = async (key: string, stored: unknown): Promise<unknown> => {
		if (manifest.settings[key]?.type !== "secret") return isSealed(stored) ? null : stored;
		const value = isSealed(stored) ? await secrets.open(manifest.id, key, stored) : stored;
		if (typeof value === "string" && (await secrets.stale(stored))) {
			// Seal what was saved before there was a key, or under an older one, unless it changed meanwhile.
			const sealed = await secrets.seal(manifest.id, key, value);
			db.run(`UPDATE _crm_plugin_kv SET value = ?, revision = revision + 1 WHERE plugin_id = ? AND key = ? AND value = ?`, [
				JSON.stringify(sealed),
				manifest.id,
				`$settings:${key}`,
				JSON.stringify(stored),
			]);
		}
		return value;
	};
	const validateOne = (key: string, value: unknown): unknown => {
		const field = manifest.settings[key];
		if (!field) throw new CrmError("UNKNOWN_SETTING", `Unknown setting "${key}"`, 400);
		if (value === null || value === undefined) return null;
		switch (field.type) {
			case "string":
			case "secret":
				if (typeof value !== "string") throw new CrmError("INVALID_SETTING", `${field.label} must be text`);
				return value;
			case "number": {
				const n = Number(value);
				if (!Number.isFinite(n)) throw new CrmError("INVALID_SETTING", `${field.label} must be a number`);
				if ((field.min !== undefined && n < field.min) || (field.max !== undefined && n > field.max)) {
					throw new CrmError("INVALID_SETTING", `${field.label} is out of range`);
				}
				return n;
			}
			case "boolean":
				if (typeof value !== "boolean") throw new CrmError("INVALID_SETTING", `${field.label} must be true or false`);
				return value;
			case "select":
				if (!field.options.some((o) => o.value === value)) throw new CrmError("INVALID_SETTING", `${field.label} has an unknown option`);
				return value;
		}
	};
	const defaults = (): Record<string, unknown> => {
		const out: Record<string, unknown> = {};
		for (const [key, field] of Object.entries(manifest.settings)) {
			out[key] = "default" in field && field.default !== undefined ? field.default : null;
		}
		return out;
	};
	return {
		async get(key) {
			const stored = await kv.get(key);
			if (stored !== null) return (await open(key, stored)) as never;
			return (defaults()[key] ?? null) as never;
		},
		async all() {
			const out = defaults();
			for (const { key, value } of await kv.list()) if (key in manifest.settings) out[key] = await open(key, value);
			return out;
		},
		async set(key, value) {
			const clean = validateOne(key, value);
			if (clean === null) await kv.delete(key);
			else await kv.set(key, manifest.settings[key]!.type === "secret" ? await secrets.seal(manifest.id, key, String(clean)) : clean);
		},
		async overview() {
			const stored = defaults();
			for (const { key, value } of await kv.list()) if (key in manifest.settings) stored[key] = value;
			const values: Record<string, unknown> = {};
			const secretsSet: Record<string, boolean> = {};
			for (const [key, field] of Object.entries(manifest.settings)) {
				if (field.type === "secret") secretsSet[key] = stored[key] !== null && stored[key] !== "";
				else values[key] = isSealed(stored[key]) ? null : stored[key];
			}
			return { values, secretsSet };
		},
	};
}
