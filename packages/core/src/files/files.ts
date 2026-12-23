import { validationError } from "../entries/codec.js";
import { CrmError, one, type SqlValue } from "../db/driver.js";
import type { CollectionDef } from "../schema/types.js";
import { nowIso, ulid } from "../util.js";
import type { WorkspaceRuntime } from "../workspace/runtime.js";

/** One file of a `file` field, as entries hold it. The bytes are in the FileStore under its id. */
export interface FileRef {
	id: string;
	name: string;
	size: number;
	type: string;
}

/** Where the bytes live. On Cloudflare, an R2 bucket. */
export interface FileStore {
	/** Fails, keeping nothing, unless `body` is exactly `size` bytes. */
	put(id: string, body: ReadableStream<Uint8Array>, size: number): Promise<void>;
	get(id: string): Promise<ReadableStream<Uint8Array> | null>;
	/** Ids that are not there are fine. At most SWEEP_BATCH at a time. */
	delete(ids: string[]): Promise<void>;
}

/** Cloudflare takes request bodies up to 100 MB on its smaller plans. */
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
/** How long an upload waits for an entry to be saved with it. */
const UNUSED_MS = 24 * 3_600_000;
const RETRY_MS = 5 * 60_000;
const SWEEP_BATCH = 500;
const MIME = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,99}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,99}$/;

type Data = Record<string, unknown>;
type Claim = Array<{ id: string; field: string; before: string | null }>;

function refs(value: unknown): Array<{ id: string }> {
	return Array.isArray(value) ? (value as Array<{ id: string }>) : [];
}

function fileIds(def: CollectionDef, data: Data): string[] {
	return def.fields.filter((f) => f.type === "file").flatMap((f) => refs(data[f.slug]).map((r) => r.id));
}

function cleanName(name: string | null): string {
	// Control and direction-changing characters can make "exe.pdf" out of "fdp.exe".
	const clean = (name ?? "").replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "").replace(/[/\\]/g, "-").trim();
	return [...clean].slice(0, 200).join("") || "file";
}

/**
 * Which entry each file belongs to, and when its bytes may go. An upload
 * belongs to nobody until an entry is saved with it. A file is claimed before
 * its entry is written and let go only after, so a crash in between can leave
 * a file too many, never an entry whose file is gone.
 *
 * `due_at` is when the bytes are deleted: null while an entry holds the file.
 */
export class Files {
	private retryAt = 0;

	constructor(
		private readonly rt: WorkspaceRuntime,
		private readonly store: FileStore | null,
	) {}

	ready(): boolean {
		return this.store !== null;
	}

	private requireStore(): FileStore {
		if (!this.store) throw new CrmError("FILES_OFF", "This CRM has nowhere to keep files: its deployment needs an R2 bucket", 503);
		return this.store;
	}

	async upload(input: { name: string | null; type: string | null; size: number; body: ReadableStream<Uint8Array> | null; createdBy: string }): Promise<FileRef> {
		const store = this.requireStore();
		if (input.size > MAX_FILE_BYTES) throw new CrmError("PAYLOAD_TOO_LARGE", `A file can have at most ${MAX_FILE_BYTES / 1024 / 1024} MB`, 413);
		if (!input.size || !input.body) throw validationError([{ path: "file", message: "The file is empty" }]);
		const type = (input.type ?? "").split(";")[0]!.trim().toLowerCase();
		const file: FileRef = { id: ulid(this.rt.now()), name: cleanName(input.name), size: input.size, type: MIME.test(type) ? type : "application/octet-stream" };
		const due = this.rt.now() + UNUSED_MS;
		// The row comes first: bytes nobody knows of would stay for ever.
		this.rt.db.run(`INSERT INTO _crm_files (id, name, size, type, created_by, created_at, due_at) VALUES (?, ?, ?, ?, ?, ?, ?)`, [
			file.id, file.name, file.size, file.type, input.createdBy, nowIso(this.rt.now), due,
		]);
		try {
			await store.put(file.id, input.body, file.size);
		} catch (error) {
			this.letGo(`id = ?`, [file.id]);
			this.rt.log({ level: "warn", message: "Upload failed", data: String(error) });
			throw new CrmError("UPLOAD_FAILED", "The file did not arrive whole. Try again.", 502);
		}
		this.rt.requestWake(due);
		return file;
	}

	/**
	 * Fill in what each file of `values` is, from what was uploaded and never
	 * from the caller. Refuses files that are gone or another entry's.
	 */
	resolve(def: CollectionDef, values: Data, entryId: string | null, previous: Data = {}): Data {
		const fields = def.fields.filter((f) => f.type === "file" && refs(values[f.slug]).length);
		if (!fields.length) return values;
		const out = { ...values };
		const seen = new Set(fileIds(def, { ...previous, ...Object.fromEntries(def.fields.filter((f) => f.slug in values).map((f) => [f.slug, null])) }));
		for (const field of fields) {
			out[field.slug] = refs(values[field.slug]).map(({ id }) => {
				const row = one(this.rt.db, `SELECT * FROM _crm_files WHERE id = ?`, [id]);
				const usable = row && (row.entry_id === null ? Number(row.due_at) > this.rt.now() : row.entry_id === entryId && row.due_at === null);
				if (!usable) throw validationError([{ path: field.slug, message: "A file is no longer there, or belongs to another entry. Upload it again" }]);
				if (seen.has(id)) throw validationError([{ path: field.slug, message: "The same file is there twice" }]);
				seen.add(id);
				return { id, name: String(row.name), size: Number(row.size), type: String(row.type) };
			});
		}
		return out;
	}

	/** Write an entry that holds the files in `values`. */
	async attaching<T>(def: CollectionDef, entryId: string, customerId: string | null, values: Data, write: () => Promise<T>): Promise<T> {
		const claim = this.claim(def, entryId, customerId, values);
		try {
			return await write();
		} catch (error) {
			// Only a refusal says for sure that nothing was written.
			if (error instanceof CrmError) this.release(claim);
			throw error;
		}
	}

	private claim(def: CollectionDef, entryId: string, customerId: string | null, values: Data): Claim {
		const claim: Claim = [];
		this.rt.db.transaction(() => {
			// Plugins ran since the files were looked up, so look again.
			this.resolve(def, values, entryId);
			for (const field of def.fields.filter((f) => f.type === "file")) {
				for (const { id } of refs(values[field.slug])) {
					const row = one(this.rt.db, `SELECT field FROM _crm_files WHERE id = ?`, [id])!;
					claim.push({ id, field: field.slug, before: row.field === null ? null : String(row.field) });
					this.rt.db.run(`UPDATE _crm_files SET collection = ?, entry_id = ?, customer_id = ?, field = ?, due_at = NULL WHERE id = ?`, [def.slug, entryId, customerId, field.slug, id]);
				}
			}
		});
		return claim;
	}

	private release(claim: Claim): void {
		const due = this.rt.now() + UNUSED_MS;
		this.rt.db.transaction(() => {
			for (const { id, before } of claim) {
				if (before !== null) this.rt.db.run(`UPDATE _crm_files SET field = ? WHERE id = ?`, [before, id]);
				else this.rt.db.run(`UPDATE _crm_files SET collection = NULL, entry_id = NULL, customer_id = NULL, field = NULL, due_at = ? WHERE id = ? AND due_at IS NULL`, [due, id]);
			}
		});
		if (claim.length) this.rt.requestWake(due);
	}

	/** After a save: what the entry had and no longer has. */
	dropRemoved(def: CollectionDef, entryId: string, before: Data, after: Data): void {
		const kept = new Set(fileIds(def, after));
		for (const id of fileIds(def, before)) if (!kept.has(id)) this.letGo(`id = ? AND entry_id = ?`, [id, entryId]);
	}

	dropEntry(entryId: string): void {
		this.letGo(`entry_id = ?`, [entryId]);
	}

	dropCustomer(customerId: string): void {
		this.letGo(`customer_id = ?`, [customerId]);
	}

	moved(entryId: string, customerId: string): void {
		this.rt.db.run(`UPDATE _crm_files SET customer_id = ? WHERE entry_id = ? AND customer_id IS NOT ?`, [customerId, entryId, customerId]);
	}

	/** After a schema change: files of fields that are no longer there. */
	dropFieldless(collections: CollectionDef[]): void {
		const known = new Set(collections.flatMap((c) => c.fields.filter((f) => f.type === "file").map((f) => `${c.slug}.${f.slug}`)));
		for (const row of this.rt.db.all(`SELECT DISTINCT collection, field FROM _crm_files WHERE collection IS NOT NULL AND due_at IS NULL`)) {
			if (!known.has(`${row.collection}.${row.field}`)) this.letGo(`collection = ? AND field = ?`, [row.collection!, row.field!]);
		}
	}

	private letGo(where: string, params: SqlValue[]): void {
		const now = this.rt.now();
		if (this.rt.db.run(`UPDATE _crm_files SET due_at = ? WHERE ${where} AND (due_at IS NULL OR due_at > ?)`, [now, ...params, now]).changes) this.rt.requestWake(now);
	}

	async open(collection: string, entryId: string, fileId: string): Promise<{ file: FileRef; body: ReadableStream<Uint8Array> }> {
		const missing = new CrmError("NOT_FOUND", "No such file on this entry", 404);
		const row = one(this.rt.db, `SELECT * FROM _crm_files WHERE id = ? AND collection = ? AND entry_id = ? AND due_at IS NULL`, [fileId, collection, entryId]);
		if (!row) throw missing;
		const body = await this.requireStore().get(fileId);
		if (!body) throw missing;
		return { file: { id: fileId, name: String(row.name), size: Number(row.size), type: String(row.type) }, body };
	}

	nextDue(): number | null {
		if (!this.store) return null;
		const due = one(this.rt.db, `SELECT MIN(due_at) AS t FROM _crm_files WHERE due_at IS NOT NULL`)?.t;
		return due == null ? null : Math.max(Number(due), this.retryAt);
	}

	/** Delete the bytes nobody holds. Nothing can claim a file once it is due, so none is taken back meanwhile. */
	async sweep(): Promise<void> {
		if (!this.store || this.rt.now() < this.retryAt) return;
		const ids = this.rt.db.all(`SELECT id FROM _crm_files WHERE due_at <= ? ORDER BY due_at LIMIT ?`, [this.rt.now(), SWEEP_BATCH]).map((r) => String(r.id));
		if (!ids.length) return;
		try {
			await this.store.delete(ids);
		} catch (error) {
			this.retryAt = this.rt.now() + RETRY_MS;
			this.rt.log({ level: "error", message: "Deleting files failed; trying again later", data: String(error) });
			return;
		}
		this.rt.db.transaction(() => {
			for (const id of ids) this.rt.db.run(`DELETE FROM _crm_files WHERE id = ?`, [id]);
		});
	}
}

/** What browsers show without running anything in it. The rest is only ever downloaded. */
const INLINE = new Set(["application/pdf", "image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]);

/** Uploads are strangers' content on the CRM's own address, so nothing in one may run there. */
export function fileResponse({ file, body }: { file: FileRef; body: ReadableStream<Uint8Array> }, inline: boolean): Response {
	const shown = inline && INLINE.has(file.type);
	const ascii = file.name.replace(/[^\x20-\x7e]|["\\%]/g, "_");
	const encoded = encodeURIComponent(file.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
	return new Response(body as BodyInit, {
		headers: {
			"content-type": file.type,
			"content-length": String(file.size),
			"content-disposition": `${shown ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${encoded}`,
			"x-content-type-options": "nosniff",
			"cache-control": "private, no-store",
			// Chrome's PDF viewer does not open in a sandbox.
			"content-security-policy": shown && file.type === "application/pdf" ? "frame-ancestors 'self'" : "default-src 'none'; sandbox; frame-ancestors 'self'",
		},
	});
}
