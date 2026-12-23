import { can, TOKEN_SCOPES, type Principal } from "../auth/auth.js";
import { OAuthError, scopesUpTo } from "../auth/oauth.js";
import { CrmError } from "../db/driver.js";
import type { WorkspaceRuntime } from "../workspace/runtime.js";
import { isRecord } from "../util.js";

/** The app's page where a person approves an assistant. */
export const AUTHORIZE_PATH = "/oauth/authorize";
export const WELL_KNOWN = "/.well-known/";
const RESOURCE_METADATA = "/.well-known/oauth-protected-resource";

const mcpUrl = (url: URL) => `${url.origin}/api/mcp`;

/** Assistants that run in a browser call these from their own site. No cookie is read here, so any site may. */
export const OAUTH_CORS: Record<string, string> = {
	"access-control-allow-origin": "*",
	"access-control-allow-methods": "GET, POST, OPTIONS",
	"access-control-allow-headers": "authorization, content-type, accept, mcp-protocol-version, mcp-session-id",
	"access-control-expose-headers": "www-authenticate",
	"access-control-max-age": "86400",
};

function reply(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...OAUTH_CORS, ...headers } });
}

/** On a 401 from the MCP server: where to find out how to sign in (RFC 9728). */
export function authenticateHeader(url: URL): string {
	return `Bearer resource_metadata="${url.origin}${RESOURCE_METADATA}/api/mcp"`;
}

/** What an assistant reads to find its way: RFC 9728 for the MCP server, RFC 8414 for the sign-in. */
export function wellKnown(url: URL): Response | null {
	switch (url.pathname) {
		case RESOURCE_METADATA:
		case `${RESOURCE_METADATA}/api/mcp`:
			return reply({ resource: mcpUrl(url), authorization_servers: [url.origin], scopes_supported: TOKEN_SCOPES, bearer_methods_supported: ["header"], resource_name: "the-crm" });
		case "/.well-known/oauth-authorization-server":
			return reply({
				issuer: url.origin,
				authorization_endpoint: `${url.origin}${AUTHORIZE_PATH}`,
				token_endpoint: `${url.origin}/api/oauth/token`,
				registration_endpoint: `${url.origin}/api/oauth/register`,
				revocation_endpoint: `${url.origin}/api/oauth/revoke`,
				scopes_supported: TOKEN_SCOPES,
				response_types_supported: ["code"],
				grant_types_supported: ["authorization_code", "refresh_token"],
				code_challenge_methods_supported: ["S256"],
				token_endpoint_auth_methods_supported: ["none"],
				revocation_endpoint_auth_methods_supported: ["none"],
				authorization_response_iss_parameter_supported: true,
			});
	}
	return null;
}

/** The endpoints assistants call without a session. Null for anything else under /api/oauth. */
export async function oauthPublic(rt: WorkspaceRuntime, request: Request, url: URL, action: string | undefined, text: () => Promise<string>): Promise<Response | null> {
	if (action !== "register" && action !== "token" && action !== "revoke") return null;
	if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: OAUTH_CORS });
	if (request.method !== "POST") return reply({ error: "invalid_request", error_description: "Use POST" }, 405, { allow: "POST" });
	try {
		if (action === "register") {
			let body: unknown;
			try {
				body = JSON.parse(await text());
			} catch (error) {
				if (error instanceof CrmError) throw error;
				throw new OAuthError("invalid_client_metadata", "Send a JSON object");
			}
			const client = rt.oauth.register(body, request.headers.get("cf-connecting-ip") ?? "unknown");
			return reply(
				{
					client_id: client.id,
					client_id_issued_at: Math.floor(client.createdAt / 1000),
					client_name: client.name,
					redirect_uris: client.redirectUris,
					grant_types: ["authorization_code", "refresh_token"],
					response_types: ["code"],
					token_endpoint_auth_method: "none",
				},
				201,
			);
		}
		const form = Object.fromEntries(new URLSearchParams(await text()));
		if (action === "revoke") {
			await rt.oauth.revoke(form.token ?? "");
			return reply({});
		}
		return reply(await rt.oauth.token(form, mcpUrl(url)));
	} catch (error) {
		if (error instanceof OAuthError) return reply({ error: error.code, error_description: error.message }, error.status, error.status === 429 ? { "retry-after": "60" } : {});
		if (error instanceof CrmError) return reply({ error: "invalid_request", error_description: error.message }, error.status);
		throw error;
	}
}

/** Behind the approval page: what is asked (GET), and the person's answer (POST). */
export async function oauthConsent(rt: WorkspaceRuntime, method: string, url: URL, principal: Principal, body: () => Promise<Record<string, unknown>>): Promise<unknown> {
	// Only a person at the app may let an assistant in; a token must not make more tokens.
	if (principal.scopes !== null) throw new CrmError("FORBIDDEN", "Sign in to the app to approve this", 403);
	const allowed = (scope: string) => scopesUpTo(scope).filter((s) => (s !== "admin" && s !== "schema") || can(principal, "schema:manage"));
	if (method === "GET") {
		const request = rt.oauth.checkRequest(Object.fromEntries(url.searchParams), mcpUrl(url));
		const target = new URL(request.redirectUri);
		return {
			client: { name: request.client.name, redirect: target.host || target.protocol.replace(":", "") },
			scopes: allowed(request.scope),
			user: { name: principal.user.name, email: principal.user.email },
			workspace: rt.workspaceName(),
		};
	}
	const { params, scope, approve } = await body();
	const request = rt.oauth.checkRequest(isRecord(params) ? params : {}, mcpUrl(url));
	if (approve !== true) return { redirect: rt.oauth.deny(request, url.origin) };
	if (!allowed(request.scope).includes(String(scope))) throw new CrmError("VALIDATION_ERROR", "Pick one of the offered kinds of access", 400);
	return { redirect: await rt.oauth.approve(request, scope, principal.user.id, url.origin) };
}
