import { one, type SqlDriver } from "../db/driver.js";
import { parseJson, sha256Hex } from "../util.js";

/** `link`: a sign-in link an admin hands over, or the key setup leaves its browser with. */
export type OnceKind = "link";

/** Secrets that work once and for a while. Only their hash is stored. */
export class OnceStore {
	constructor(
		private readonly db: SqlDriver,
		private readonly now: () => number,
	) {}

	async put(kind: OnceKind, secret: string, data: unknown, ttlMs: number): Promise<void> {
		const hash = await sha256Hex(`${kind}:${secret}`);
		this.db.transaction(() => {
			this.db.run(`DELETE FROM _crm_once WHERE expires_at < ?`, [this.now()]);
			this.db.run(`INSERT INTO _crm_once (hash, kind, data, expires_at) VALUES (?, ?, ?, ?)`, [hash, kind, JSON.stringify(data), this.now() + ttlMs]);
		});
	}

	/** Gone once read, whatever happens next. */
	async take<T>(kind: OnceKind, secret: string): Promise<T | null> {
		const hash = await sha256Hex(`${kind}:${secret}`);
		return this.db.transaction(() => {
			const row = one(this.db, `SELECT data, expires_at FROM _crm_once WHERE hash = ?`, [hash]);
			this.db.run(`DELETE FROM _crm_once WHERE hash = ?`, [hash]);
			return row && Number(row.expires_at) > this.now() ? parseJson<T | null>(row.data, null) : null;
		});
	}
}
