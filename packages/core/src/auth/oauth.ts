import { CrmError, one, type SqlDriver } from "../db/driver.js";
import { isRecord, nowIso, parseJson, sha256Hex, ulid } from "../util.js";
import { randomSecret, TOKEN_SCOPES } from "./auth.js";
import { networkOf, RateLimiter } from "./limiter.js";

const CODE_TTL_MS = 10 * 60_000;
export const ACCESS_TTL_MS = 3600_000;
const REFRESH_TTL_MS = 90 * 24 * 3600_000;

/** Registration is open to anyone, so what it leaves behind is limited. */
const REGISTRATIONS_PER_MINUTE = 10;
const MAX_UNUSED_CLIENTS = 500;
/** Long enough for a person to read the approval page: a flood must not push them out of it. */
const APPROVAL_MS = 15 * 60_000;
const UNUSED_CLIENT_TTL_MS = 24 * 3600_000;
const IDLE_CLIENT_TTL_MS = 90 * 24 * 3600_000;

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** Editors that take the answer on their own link type. Any other scheme could run code or open anything. */
const APP_SCHEMES = new Set(["cursor:", "vscode:", "vscode-insiders:", "windsurf:"]);

/** An OAuth error, in the names RFC 6749 and 7591 give them. */
export class OAuthError extends Error {
	constructor(
		readonly code: string,
		message: string,
		readonly status = 400,
	) {
		super(message);
	}
}

export interface OAuthClient {
	id: string;
	name: string;
	redirectUris: string[];
	createdAt: number;
}

export interface AuthorizeRequest {
	client: OAuthClient;
	redirectUri: string;
	/** The most the client asked for. */
	scope: string;
	state: string | null;
	challenge: string;
}

export interface TokenSet {
	access_token: string;
	refresh_token: string;
	token_type: "Bearer";
	expires_in: number;
	scope: string;
}

function parseUrl(value: string): URL | null {
	try {
		return new URL(value);
	} catch {
		return null;
	}
}

function redirectProblem(uri: string): string | null {
	const url = parseUrl(uri);
	if (!url || uri.length > 2000) return "Invalid redirect URI";
	if (url.hash || uri.includes("#")) return "Redirect URIs cannot have a fragment";
	if (url.username || url.password) return "Redirect URIs cannot carry credentials";
	if (url.protocol === "https:" || APP_SCHEMES.has(url.protocol)) return null;
	if (url.protocol === "http:") return LOOPBACK.has(url.hostname) ? null : "HTTP redirect URIs are only allowed for localhost";
	return `Unsupported redirect URI scheme: ${url.protocol}`;
}

/** Exactly as registered, except a program on the person's own computer may listen on any port (RFC 8252). */
function redirectAllowed(uri: string, registered: string[]): boolean {
	if (redirectProblem(uri)) return false;
	if (registered.includes(uri)) return true;
	const portless = (value: string) => {
		const url = parseUrl(value);
		if (!url || url.protocol !== "http:" || !LOOPBACK.has(url.hostname)) return null;
		url.port = "";
		return url.href;
	};
	const wanted = portless(uri);
	return wanted !== null && registered.some((r) => portless(r) === wanted);
}

async function s256(verifier: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
	return btoa(String.fromCharCode(...new Uint8Array(digest))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

/** Scopes contain one another here, so a request comes down to its widest. */
function widest(requested: string[]): string | null {
	return [...TOKEN_SCOPES].reverse().find((s) => requested.includes(s)) ?? null;
}

/** The scopes a person may give when a client asked for `scope`: that one and the narrower ones. */
export function scopesUpTo(scope: string): string[] {
	return TOKEN_SCOPES.slice(0, TOKEN_SCOPES.indexOf(scope as (typeof TOKEN_SCOPES)[number]) + 1);
}

/**
 * OAuth 2.1 for assistants: they register themselves (RFC 7591), a signed-in
 * person approves them, and they trade the code for tokens, with PKCE.
 *
 * A connection is one row of `_crm_tokens` whose secrets change on every
 * refresh. So it is listed and revoked like any token, and works only at /api/mcp.
 */
export class OAuth {
	private readonly registrations: RateLimiter;

	constructor(
		private readonly db: SqlDriver,
		private readonly now: () => number = Date.now,
	) {
		this.registrations = new RateLimiter(REGISTRATIONS_PER_MINUTE, now);
	}

	// ── Clients ──

	register(input: unknown, from: string): OAuthClient {
		if (!isRecord(input)) throw new OAuthError("invalid_client_metadata", "Send a JSON object");
		const uris = input.redirect_uris;
		if (!Array.isArray(uris) || !uris.length || uris.length > 10 || uris.some((u) => typeof u !== "string")) {
			throw new OAuthError("invalid_redirect_uri", "redirect_uris must be a list of 1 to 10 addresses");
		}
		for (const uri of uris as string[]) {
			const problem = redirectProblem(uri);
			if (problem) throw new OAuthError("invalid_redirect_uri", problem);
		}
		const listed = (key: string, needs: string) => {
			const value = input[key];
			if (value !== undefined && (!Array.isArray(value) || !value.includes(needs))) throw new OAuthError("invalid_client_metadata", `${key} must include ${needs}`);
		};
		listed("grant_types", "authorization_code");
		listed("response_types", "code");
		const busy = () => new OAuthError("temporarily_unavailable", "Too many registrations; try again in a minute", 429);
		if (!this.registrations.allow(networkOf(from))) throw busy();

		// Shown to the person who approves it, so nothing that hides or reorders text.
		const name = typeof input.client_name === "string" ? input.client_name.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "").trim().slice(0, 80) : "";
		const client: OAuthClient = { id: ulid(), name: name || "Unnamed app", redirectUris: [...new Set(uris as string[])], createdAt: this.now() };
		this.db.transaction(() => {
			this.prune();
			if (Number(one(this.db, `SELECT COUNT(*) AS n FROM _crm_oauth_clients WHERE approved_at IS NULL`)?.n) >= MAX_UNUSED_CLIENTS) throw busy();
			this.db.run(`INSERT INTO _crm_oauth_clients (id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)`, [client.id, client.name, JSON.stringify(client.redirectUris), client.createdAt]);
		});
		return client;
	}

	/** Forget clients nobody approved, or whose connections are long gone. */
	private prune(): void {
		const idle = `NOT EXISTS (SELECT 1 FROM _crm_tokens t WHERE t.client_id = _crm_oauth_clients.id)`;
		this.db.run(`DELETE FROM _crm_oauth_clients WHERE ${idle} AND ((approved_at IS NULL AND created_at < ?) OR approved_at < ?)`, [
			this.now() - UNUSED_CLIENT_TTL_MS,
			this.now() - IDLE_CLIENT_TTL_MS,
		]);
		this.db.run(`DELETE FROM _crm_oauth_clients WHERE id IN (SELECT id FROM _crm_oauth_clients WHERE approved_at IS NULL ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET ?) AND created_at < ?`, [
			MAX_UNUSED_CLIENTS - 1,
			this.now() - APPROVAL_MS,
		]);
		this.db.run(`DELETE FROM _crm_oauth_codes WHERE expires_at < ?`, [this.now()]);
		this.db.run(`DELETE FROM _crm_tokens WHERE refresh_expires_at < ?`, [this.now()]);
	}

	private client(id: unknown): OAuthClient | null {
		const row = typeof id === "string" ? one(this.db, `SELECT * FROM _crm_oauth_clients WHERE id = ?`, [id]) : null;
		return row ? { id: String(row.id), name: String(row.name), redirectUris: parseJson<string[]>(row.redirect_uris, []), createdAt: Number(row.created_at) } : null;
	}

	// ── Approval ──

	/** Check what an app sent the person here with. Nothing is sent back to an address that is not the app's own. */
	checkRequest(params: Record<string, unknown>, resource: string): AuthorizeRequest {
		const bad = (message: string) => new CrmError("INVALID_AUTHORIZATION", message, 400);
		const client = this.client(params.client_id);
		if (!client) throw bad("This app is not registered here. Start again from the app.");
		const redirectUri = String(params.redirect_uri ?? "");
		if (!redirectAllowed(redirectUri, client.redirectUris)) throw bad("The app asked to answer at an address it did not register.");
		if (params.response_type !== "code") throw bad("The app asked for a kind of answer that is not supported.");
		if (params.code_challenge_method !== "S256" || typeof params.code_challenge !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(params.code_challenge)) {
			throw bad("The app must use PKCE with S256.");
		}
		if (!sameResource(params.resource, resource)) throw bad("The app asked for access to somewhere else.");
		const requested = typeof params.scope === "string" ? params.scope.split(" ").filter(Boolean) : [];
		const scope = requested.length ? widest(requested) : "write";
		if (!scope) throw bad(`Unknown scope; use ${TOKEN_SCOPES.join(", ")}.`);
		return { client, redirectUri, scope, state: typeof params.state === "string" ? params.state : null, challenge: params.code_challenge };
	}

	/** Where to send the person after they approve, carrying a code only this app can use, once. */
	async approve(request: AuthorizeRequest, scope: unknown, userId: string, issuer: string): Promise<string> {
		if (typeof scope !== "string" || !scopesUpTo(request.scope).includes(scope)) throw new CrmError("VALIDATION_ERROR", "Pick one of the offered kinds of access", 400);
		const code = randomSecret();
		const hash = await sha256Hex(code);
		this.db.transaction(() => {
			this.db.run(`INSERT INTO _crm_oauth_codes (hash, client_id, user_id, redirect_uri, scope, challenge, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)`, [
				hash,
				request.client.id,
				userId,
				request.redirectUri,
				scope,
				request.challenge,
				this.now() + CODE_TTL_MS,
			]);
			this.db.run(`UPDATE _crm_oauth_clients SET approved_at = ? WHERE id = ?`, [this.now(), request.client.id]);
		});
		return answer(request, { code }, issuer);
	}

	deny(request: AuthorizeRequest, issuer: string): string {
		return answer(request, { error: "access_denied", error_description: "The person said no" }, issuer);
	}

	// ── Tokens ──

	async token(form: Record<string, string>, resource: string): Promise<TokenSet> {
		if (!sameResource(form.resource, resource)) throw new OAuthError("invalid_target", "Tokens are only issued for this workspace's MCP server");
		if (form.grant_type === "authorization_code") return this.exchange(form);
		if (form.grant_type === "refresh_token") return this.refresh(form);
		throw new OAuthError("unsupported_grant_type", "Use authorization_code or refresh_token");
	}

	private async exchange(form: Record<string, string>): Promise<TokenSet> {
		const refused = new OAuthError("invalid_grant", "The code is not valid, or was already used");
		const [hash, challenge, next] = await Promise.all([sha256Hex(form.code ?? ""), s256(form.code_verifier ?? ""), newSecrets()]);
		return this.db.transaction(() => {
			// Taken out before it is checked: a code gets one try.
			const row = one(this.db, `SELECT * FROM _crm_oauth_codes WHERE hash = ?`, [hash]);
			this.db.run(`DELETE FROM _crm_oauth_codes WHERE hash = ?`, [hash]);
			const client = row && this.client(row.client_id);
			const valid =
				row && client && Number(row.expires_at) > this.now() && row.client_id === form.client_id && row.redirect_uri === form.redirect_uri && row.challenge === challenge && this.active(String(row.user_id));
			if (!valid) return null;
			this.db.run(
				`INSERT INTO _crm_tokens (id, user_id, name, prefix, hash, scopes, expires_at, created_at, client_id, refresh_hash, refresh_expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					ulid(),
					String(row.user_id),
					client.name,
					next.access.slice(0, 11),
					next.accessHash,
					JSON.stringify([row.scope]),
					new Date(this.now() + ACCESS_TTL_MS).toISOString(),
					nowIso(this.now),
					client.id,
					next.refreshHash,
					this.now() + REFRESH_TTL_MS,
				],
			);
			return tokenSet(next, String(row.scope));
		}) ?? fail(refused);
	}

	private async refresh(form: Record<string, string>): Promise<TokenSet> {
		const [hash, next] = await Promise.all([sha256Hex(form.refresh_token ?? ""), newSecrets()]);
		return this.db.transaction(() => {
			const row = one(this.db, `SELECT * FROM _crm_tokens WHERE refresh_hash = ?`, [hash]);
			if (!row) {
				// A refresh token already traded in: somebody has a copy. End the connection for both.
				this.db.run(`DELETE FROM _crm_tokens WHERE id IN (SELECT token_id FROM _crm_used_refresh WHERE hash = ?)`, [hash]);
				return null;
			}
			if (row.client_id !== form.client_id || Number(row.refresh_expires_at) < this.now() || !this.active(String(row.user_id))) return null;
			this.db.run(`UPDATE _crm_tokens SET prefix = ?, hash = ?, expires_at = ?, refresh_hash = ?, refresh_expires_at = ? WHERE id = ?`, [
				next.access.slice(0, 11),
				next.accessHash,
				new Date(this.now() + ACCESS_TTL_MS).toISOString(),
				next.refreshHash,
				this.now() + REFRESH_TTL_MS,
				String(row.id),
			]);
			// All of them, not only the last: whoever has a copy can trade twice before the owner comes back.
			this.db.run(`DELETE FROM _crm_used_refresh WHERE used_at < ?`, [this.now() - REFRESH_TTL_MS]);
			this.db.run(`INSERT INTO _crm_used_refresh (hash, token_id, used_at) VALUES (?, ?, ?)`, [hash, String(row.id), this.now()]);
			return tokenSet(next, parseJson<string[]>(row.scopes, []).join(" "));
		}) ?? fail(new OAuthError("invalid_grant", "The refresh token is not valid, or was already used"));
	}

	/** Either token ends the whole connection. Unknown ones are fine (RFC 7009). */
	async revoke(token: string): Promise<void> {
		const hash = await sha256Hex(token);
		this.db.run(`DELETE FROM _crm_tokens WHERE client_id IS NOT NULL AND (hash = ? OR refresh_hash = ?)`, [hash, hash]);
	}

	private active(userId: string): boolean {
		return !!one(this.db, `SELECT 1 AS yes FROM _crm_users WHERE id = ? AND disabled = 0`, [userId]);
	}
}

function fail(error: Error): never {
	throw error;
}

function sameResource(given: unknown, resource: string): boolean {
	return given === undefined || given === "" || (typeof given === "string" && [resource, new URL(resource).origin].includes(given.replace(/\/$/, "")));
}

function answer(request: AuthorizeRequest, params: Record<string, string>, issuer: string): string {
	const url = new URL(request.redirectUri);
	for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
	if (request.state !== null) url.searchParams.set("state", request.state);
	// Lets an app that talks to several servers tell whose answer this is (RFC 9207).
	url.searchParams.set("iss", issuer);
	return url.href;
}

async function newSecrets() {
	const access = `crm_${randomSecret()}`;
	const refresh = `crmr_${randomSecret()}`;
	const [accessHash, refreshHash] = await Promise.all([sha256Hex(access), sha256Hex(refresh)]);
	return { access, refresh, accessHash, refreshHash };
}

function tokenSet(secrets: { access: string; refresh: string }, scope: string): TokenSet {
	return { access_token: secrets.access, refresh_token: secrets.refresh, token_type: "Bearer", expires_in: ACCESS_TTL_MS / 1000, scope };
}
