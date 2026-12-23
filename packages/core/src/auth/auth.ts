import { CrmError, one, type Row, type SqlDriver, type SqlValue } from "../db/driver.js";
import { encodeCursor, decodeCursor, nowIso, parseJson, sha256Hex, ulid } from "../util.js";

/** Role levels. Gaps leave room for roles in between without renumbering stored users. */
export const ROLE = { VIEWER: 10, MEMBER: 30, MANAGER: 40, ADMIN: 50 } as const;
export const ROLE_LEVELS: number[] = Object.values(ROLE);
export const ROLE_NAMES: Record<number, RoleName> = { 10: "viewer", 30: "member", 40: "manager", 50: "admin" };
export type RoleName = "viewer" | "member" | "manager" | "admin";

/** A role's level from its name or its number. */
export function roleLevel(value: unknown): number | null {
	if (typeof value === "number" && ROLE_LEVELS.includes(value)) return value;
	const entry = Object.entries(ROLE_NAMES).find(([, name]) => name === value);
	return entry ? Number(entry[0]) : null;
}

/** From narrowest to widest: each allows what the ones before it do. */
export const TOKEN_SCOPES = ["read", "write", "schema", "admin"] as const;

export type Permission =
	| "entries:read"
	| "entries:write"
	| "entries:delete"
	| "schema:manage"
	| "settings:manage"
	| "email:manage"
	| "users:manage"
	| "plugins:manage";

const PERMISSION_ROLE: Record<Permission, number> = {
	"entries:read": ROLE.VIEWER,
	"entries:write": ROLE.MEMBER,
	"entries:delete": ROLE.MANAGER,
	"schema:manage": ROLE.ADMIN,
	"settings:manage": ROLE.ADMIN,
	"email:manage": ROLE.ADMIN,
	"users:manage": ROLE.ADMIN,
	"plugins:manage": ROLE.ADMIN,
};

export const PERMISSIONS = Object.keys(PERMISSION_ROLE) as Permission[];

/** The token scopes that allow each permission, on top of the user's role. */
const PERMISSION_SCOPE: Record<Permission, string[]> = {
	"entries:read": ["read", "write", "schema"],
	"entries:write": ["write", "schema"],
	"entries:delete": ["write", "schema"],
	"schema:manage": ["schema"],
	"settings:manage": ["schema"],
	// Not `schema`: who email is from, like people and plugins, takes the whole account.
	"email:manage": [],
	"users:manage": [],
	"plugins:manage": [],
};

export interface User {
	id: string;
	email: string;
	name: string | null;
	role: number;
	disabled: boolean;
	createdAt: string;
	updatedAt: string;
	lastLogin: string | null;
}

export interface Principal {
	user: User;
	/** Null for a browser session, which carries the user's full role. */
	scopes: string[] | null;
	/** The OAuth client whose connection this is. Such a token works only at /api/mcp. */
	clientId?: string;
}

export interface TokenInfo {
	id: string;
	name: string;
	prefix: string;
	scopes: string[];
	userId: string;
	expiresAt: string | null;
	lastUsedAt: string | null;
	createdAt: string;
	/** A connection an assistant made with OAuth, rather than a token somebody created. */
	connection: boolean;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const INVITE_TTL_MS = 7 * 24 * 3600 * 1000;

export function randomSecret(bytes = 32): string {
	const raw = crypto.getRandomValues(new Uint8Array(bytes));
	return btoa(String.fromCharCode(...raw)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function hydrateUser(row: Row): User {
	return {
		id: String(row.id),
		email: String(row.email),
		name: row.name == null ? null : String(row.name),
		role: Number(row.role),
		disabled: Number(row.disabled) === 1,
		createdAt: String(row.created_at),
		updatedAt: String(row.updated_at),
		lastLogin: row.last_login == null ? null : String(row.last_login),
	};
}

function hydrateToken(row: Row): TokenInfo {
	return {
		id: String(row.id),
		name: String(row.name),
		prefix: String(row.prefix),
		scopes: parseJson<string[]>(row.scopes, []),
		userId: String(row.user_id),
		// A connection lasts as long as it can be refreshed, not as long as its current secret.
		expiresAt: row.refresh_expires_at != null ? new Date(Number(row.refresh_expires_at)).toISOString() : row.expires_at == null ? null : String(row.expires_at),
		lastUsedAt: row.last_used_at == null ? null : String(row.last_used_at),
		connection: row.client_id != null,
		createdAt: String(row.created_at),
	};
}

export function can(principal: Principal | null, permission: Permission): boolean {
	if (!principal || principal.user.disabled) return false;
	if (principal.user.role < PERMISSION_ROLE[permission]) return false;
	if (principal.scopes === null || principal.scopes.includes("admin")) return true;
	const needed = PERMISSION_SCOPE[permission];
	return needed.length > 0 && needed.some((s) => principal.scopes!.includes(s));
}

export function require(principal: Principal | null, permission: Permission): Principal {
	if (!principal) throw new CrmError("NOT_AUTHENTICATED", "Sign in first", 401);
	if (!can(principal, permission)) throw new CrmError("FORBIDDEN", "You do not have permission to do that", 403);
	return principal;
}

/**
 * The workspace's people, their API tokens and invites. Secrets are random;
 * only their SHA-256 is stored. Browser sessions are Better Auth's.
 */
export class Auth {
	constructor(
		private readonly db: SqlDriver,
		private readonly now: () => number = Date.now,
	) {}

	// ── Users ──

	get(id: string): User | null {
		const row = one(this.db, `SELECT * FROM _crm_users WHERE id = ?`, [id]);
		return row ? hydrateUser(row) : null;
	}

	byEmail(email: string): User | null {
		const row = one(this.db, `SELECT * FROM _crm_users WHERE email = ?`, [email.trim().toLowerCase()]);
		return row ? hydrateUser(row) : null;
	}

	list(opts: { search?: string; role?: number; cursor?: string; limit?: number } = {}): { items: User[]; nextCursor?: string } {
		const limit = Math.min(Math.max(Number(opts.limit) || 50, 1), 100);
		const offset = decodeCursor<{ o: number }>(opts.cursor)?.o ?? 0;
		const where: string[] = ["1"];
		const params: SqlValue[] = [];
		if (opts.search) {
			where.push("(email LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\')");
			const like = `%${opts.search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
			params.push(like, like);
		}
		if (opts.role !== undefined && Number.isFinite(opts.role)) {
			where.push("role = ?");
			params.push(opts.role);
		}
		const rows = this.db.all(`SELECT * FROM _crm_users WHERE ${where.join(" AND ")} ORDER BY created_at, id LIMIT ? OFFSET ?`, [
			...params,
			limit + 1,
			offset,
		]);
		const items = rows.slice(0, limit).map(hydrateUser);
		return { items, ...(rows.length > limit ? { nextCursor: encodeCursor({ o: offset + limit }) } : {}) };
	}

	count(): number {
		return Number(one(this.db, `SELECT COUNT(*) AS n FROM _crm_users`)?.n ?? 0);
	}

	create(input: { email: unknown; name?: unknown; role: unknown }): User {
		const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
		if (!EMAIL.test(email)) throw new CrmError("VALIDATION_ERROR", "A valid email is required", 400, { issues: [{ path: "email", message: "Invalid email" }] });
		const role = roleLevel(input.role);
		if (role === null) throw new CrmError("VALIDATION_ERROR", "Unknown role", 400, { issues: [{ path: "role", message: "Unknown role" }] });
		const name = typeof input.name === "string" && input.name.trim() ? input.name.trim().slice(0, 200) : null;
		if (this.byEmail(email)) throw new CrmError("EMAIL_IN_USE", "A user with that email exists", 409);
		const id = ulid();
		const now = nowIso(this.now);
		this.db.run(`INSERT INTO _crm_users (id, email, name, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`, [id, email, name, role, now, now]);
		return this.get(id)!;
	}

	update(id: string, patch: { name?: unknown; email?: unknown; role?: unknown }, actorId: string): User {
		const user = this.get(id);
		if (!user) throw new CrmError("NOT_FOUND", "No such user", 404);
		const sets: Record<string, SqlValue> = {};
		if (patch.name !== undefined) sets.name = typeof patch.name === "string" && patch.name.trim() ? patch.name.trim().slice(0, 200) : null;
		if (patch.email !== undefined) {
			const email = typeof patch.email === "string" ? patch.email.trim().toLowerCase() : "";
			if (!EMAIL.test(email)) throw new CrmError("VALIDATION_ERROR", "A valid email is required");
			const other = this.byEmail(email);
			if (other && other.id !== id) throw new CrmError("EMAIL_IN_USE", "A user with that email exists", 409);
			sets.email = email;
		}
		if (patch.role !== undefined && roleLevel(patch.role) !== user.role) {
			const role = roleLevel(patch.role);
			if (role === null) throw new CrmError("VALIDATION_ERROR", "Unknown role", 400, { issues: [{ path: "role", message: "Unknown role" }] });
			if (id === actorId) throw new CrmError("SELF_ROLE_CHANGE", "You cannot change your own role", 400);
			if (user.role === ROLE.ADMIN && this.activeAdmins() <= 1) throw new CrmError("LAST_ADMIN", "The workspace needs an admin", 400);
			sets.role = role;
		}
		sets.updated_at = nowIso(this.now);
		const cols = Object.keys(sets);
		this.db.run(`UPDATE _crm_users SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`, [...cols.map((c) => sets[c]!), id]);
		if (sets.role !== undefined && Number(sets.role) < ROLE.ADMIN) this.revokeGrants(id);
		return this.get(id)!;
	}

	/** The invites and sign-in links somebody gave out, once they may no longer give any: they would be a way back in. */
	private revokeGrants(id: string): void {
		this.db.run(`DELETE FROM _crm_invites WHERE invited_by = ?`, [id]);
		this.db.run(`DELETE FROM _crm_once WHERE json_extract(data, '$.by') = ? OR json_extract(data, '$.userId') = ?`, [id, id]);
	}

	setDisabled(id: string, disabled: boolean, actorId: string): void {
		const user = this.get(id);
		if (!user) throw new CrmError("NOT_FOUND", "No such user", 404);
		if (disabled && id === actorId) throw new CrmError("VALIDATION_ERROR", "You cannot disable yourself");
		if (disabled && user.role === ROLE.ADMIN && !user.disabled && this.activeAdmins() <= 1) {
			throw new CrmError("LAST_ADMIN", "The workspace needs an admin", 400);
		}
		this.db.run(`UPDATE _crm_users SET disabled = ?, updated_at = ? WHERE id = ?`, [disabled ? 1 : 0, nowIso(this.now), id]);
		if (disabled) this.revokeGrants(id);
	}

	private activeAdmins(): number {
		return Number(one(this.db, `SELECT COUNT(*) AS n FROM _crm_users WHERE role >= ? AND disabled = 0`, [ROLE.ADMIN])?.n ?? 0);
	}

	// ── API tokens ──

	async createToken(userId: string, input: { name?: unknown; scopes?: unknown; expiresAt?: unknown }): Promise<{ token: string; info: TokenInfo }> {
		if (!this.get(userId)) throw new CrmError("NOT_FOUND", "No such user", 404);
		const name = typeof input.name === "string" ? input.name.trim() : "";
		if (!name || name.length > 100) throw new CrmError("VALIDATION_ERROR", "Name must be 1–100 characters", 400, { issues: [{ path: "name", message: "Required" }] });
		const scopes = Array.isArray(input.scopes) ? [...new Set(input.scopes.filter((s): s is string => TOKEN_SCOPES.includes(s as never)))] : [];
		if (!scopes.length) throw new CrmError("VALIDATION_ERROR", `Pick at least one of ${TOKEN_SCOPES.join(", ")}`, 400, { issues: [{ path: "scopes", message: "Required" }] });
		let expiresAt: string | null = null;
		if (input.expiresAt != null && input.expiresAt !== "") {
			if (typeof input.expiresAt !== "string" || Number.isNaN(Date.parse(input.expiresAt))) throw new CrmError("VALIDATION_ERROR", "expiresAt must be a date");
			expiresAt = new Date(input.expiresAt).toISOString();
		}
		const token = `crm_${randomSecret()}`;
		const id = ulid();
		this.db.run(
			`INSERT INTO _crm_tokens (id, user_id, name, prefix, hash, scopes, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			[id, userId, name, token.slice(0, 11), await sha256Hex(token), JSON.stringify(scopes), expiresAt, nowIso(this.now)],
		);
		return { token, info: hydrateToken(one(this.db, `SELECT * FROM _crm_tokens WHERE id = ?`, [id])!) };
	}

	listTokens(userId?: string): TokenInfo[] {
		const rows = userId
			? this.db.all(`SELECT * FROM _crm_tokens WHERE user_id = ? ORDER BY created_at`, [userId])
			: this.db.all(`SELECT * FROM _crm_tokens ORDER BY created_at`);
		return rows.map(hydrateToken);
	}

	revokeToken(id: string): boolean {
		return this.db.run(`DELETE FROM _crm_tokens WHERE id = ?`, [id]).changes > 0;
	}

	// ── Who is asking ──

	/** The person behind a browser session. Read on every request, so disabling somebody is immediate. */
	session(userId: string): Principal | null {
		const user = this.get(userId);
		return user && !user.disabled ? { user, scopes: null } : null;
	}

	touchLogin(userId: string): void {
		this.db.run(`UPDATE _crm_users SET last_login = ? WHERE id = ?`, [nowIso(this.now), userId]);
	}

	/** The holder of an API token. */
	async authenticate(token: string): Promise<Principal> {
		if (!token.startsWith("crm_")) throw new CrmError("INVALID_TOKEN", "Unknown token format", 401);
		const row = one(
			this.db,
			`SELECT t.id AS token_id, t.client_id, t.scopes, t.expires_at, t.last_used_at, u.* FROM _crm_tokens t JOIN _crm_users u ON u.id = t.user_id WHERE t.hash = ?`,
			[await sha256Hex(token)],
		);
		if (!row) throw new CrmError("INVALID_TOKEN", "Invalid or revoked token", 401);
		if (row.expires_at != null && Date.parse(String(row.expires_at)) < this.now()) throw new CrmError("INVALID_TOKEN", "Token expired", 401);
		const user = hydrateUser(row);
		if (user.disabled) throw new CrmError("INVALID_TOKEN", "This user is disabled", 401);
		// Touch at most once a minute to keep reads cheap.
		const last = row.last_used_at ? Date.parse(String(row.last_used_at)) : 0;
		if (this.now() - last > 60_000) this.db.run(`UPDATE _crm_tokens SET last_used_at = ? WHERE id = ?`, [nowIso(this.now), String(row.token_id)]);
		return { user, scopes: parseJson<string[]>(row.scopes, []), ...(row.client_id != null && { clientId: String(row.client_id) }) };
	}

	// ── Invites ──

	async invite(input: { email: unknown; role?: unknown }, invitedBy: string): Promise<{ secret: string; email: string }> {
		const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
		if (!EMAIL.test(email)) throw new CrmError("VALIDATION_ERROR", "A valid email is required", 400, { issues: [{ path: "email", message: "Invalid email" }] });
		if (this.byEmail(email)) throw new CrmError("EMAIL_IN_USE", "A user with that email exists", 409);
		const role = input.role === undefined ? ROLE.MEMBER : roleLevel(input.role);
		if (role === null) throw new CrmError("VALIDATION_ERROR", "Unknown role", 400, { issues: [{ path: "role", message: "Unknown role" }] });
		const secret = randomSecret();
		const hash = await sha256Hex(secret);
		this.db.transaction(() => {
			// The newest invite is the one that counts: an earlier one may have had a higher role.
			this.db.run(`DELETE FROM _crm_invites WHERE email = ?`, [email]);
			this.db.run(`INSERT INTO _crm_invites (hash, email, role, invited_by, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)`, [hash, email, role, invitedBy, this.now() + INVITE_TTL_MS, nowIso(this.now)]);
		});
		return { secret, email };
	}

	async peekInvite(secret: string): Promise<{ email: string; role: number } | null> {
		const row = one(this.db, `SELECT * FROM _crm_invites WHERE hash = ? AND expires_at > ?`, [await sha256Hex(secret), this.now()]);
		return row ? { email: String(row.email), role: Number(row.role) } : null;
	}

	async acceptInvite(secret: string, name: unknown): Promise<User> {
		const hash = await sha256Hex(secret);
		const row = one(this.db, `SELECT * FROM _crm_invites WHERE hash = ? AND expires_at > ?`, [hash, this.now()]);
		if (!row) throw new CrmError("INVALID_LINK", "This link has expired or was already used. Ask for a new one.", 400);
		return this.accept(row, name);
	}

	isInvited(email: string): boolean {
		return this.pendingInvite(email) !== null;
	}

	/** Somebody who proved the invited address is theirs needs no link. */
	acceptPendingInvite(email: string): User | null {
		const row = this.pendingInvite(email);
		return row && this.accept(row, null);
	}

	private pendingInvite(email: string): Row | null {
		return one(this.db, `SELECT * FROM _crm_invites WHERE email = ? AND expires_at > ? ORDER BY created_at DESC LIMIT 1`, [email.trim().toLowerCase(), this.now()]) ?? null;
	}

	private accept(invite: Row, name: unknown): User {
		return this.db.transaction(() => {
			this.db.run(`DELETE FROM _crm_invites WHERE email = ?`, [String(invite.email)]);
			return this.create({ email: invite.email, name, role: Number(invite.role) });
		});
	}
}
