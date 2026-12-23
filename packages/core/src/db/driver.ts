/**
 * The whole CRM for one workspace lives in one SQLite database: on Cloudflare
 * that is the workspace's Durable Object storage, in tests it is node:sqlite.
 * Both are synchronous, so the driver is too. That keeps transactions honest:
 * nothing can interleave inside `transaction()`.
 */

export type SqlValue = string | number | bigint | null | ArrayBuffer | Uint8Array;
export type Row = Record<string, SqlValue>;

export interface SqlDriver {
	/** Run one statement and return every row it produced. */
	all<T extends Row = Row>(sql: string, params?: readonly SqlValue[]): T[];
	/** Run one statement for its side effects; returns affected rows. */
	run(sql: string, params?: readonly SqlValue[]): { changes: number };
	/** Run `fn` atomically. Throwing rolls back. */
	transaction<T>(fn: () => T): T;
	/** Bytes used by the database, if the backend can tell. */
	sizeBytes?(): number;
}

export function one<T extends Row = Row>(
	db: SqlDriver,
	sql: string,
	params?: readonly SqlValue[],
): T | null {
	return db.all<T>(sql, params)[0] ?? null;
}

const IDENTIFIER = /^[a-z][a-z0-9_]{0,62}$/;

/** Throws unless `name` is safe to splice into SQL as an identifier. */
export function assertIdentifier(name: string, what = "identifier"): string {
	if (!IDENTIFIER.test(name)) {
		throw new CrmError("INVALID_IDENTIFIER", `Invalid ${what} "${name}"`, 400);
	}
	return name;
}

/** Quote an already-validated identifier. */
export function q(name: string): string {
	return `"${assertIdentifier(name)}"`;
}

export class CrmError extends Error {
	constructor(
		readonly code: string,
		message: string,
		readonly status = 400,
		readonly details?: unknown,
	) {
		super(message);
		this.name = "CrmError";
	}
}
