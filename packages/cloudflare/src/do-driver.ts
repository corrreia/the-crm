import type { SqlDriver, SqlValue } from "@the-crm/core";

/**
 * SqlDriver over a Durable Object's SQLite storage. Calls are synchronous
 * and the object is single-threaded, so `transactionSync` is all the
 * isolation we need. Nested transactions join the outer one.
 */
export function durableObjectDriver(storage: DurableObjectStorage): SqlDriver {
	let depth = 0;
	const exec = (sql: string, params: readonly SqlValue[] = []) => storage.sql.exec(sql, ...(params as never[]));
	return {
		all(sql, params) {
			return exec(sql, params).toArray() as never;
		},
		run(sql, params) {
			exec(sql, params).toArray();
			const row = storage.sql.exec("SELECT changes() AS c").one() as { c: number };
			return { changes: Number(row.c) };
		},
		transaction(fn) {
			if (depth > 0) return fn();
			depth++;
			try {
				return storage.transactionSync(fn);
			} finally {
				depth--;
			}
		},
		sizeBytes() {
			return storage.sql.databaseSize;
		},
	};
}
