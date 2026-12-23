import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createWorkspace, ORIGIN, type TestWorkspace } from "./helpers.js";

const REDIRECT = "https://assistant.test/callback";
const JSON_TYPE = { "content-type": "application/json" };

async function register(t: TestWorkspace, body: unknown = { client_name: "Claude", redirect_uris: [REDIRECT] }, ip = "1.1.1.1") {
	const res = await t.raw("POST", "/api/oauth/register", { headers: { ...JSON_TYPE, "cf-connecting-ip": ip }, body: JSON.stringify(body) });
	return { status: res.status, body: (await res.json()) as any };
}

function pkce() {
	const verifier = randomBytes(32).toString("base64url");
	return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

function request(clientId: string, challenge: string, change: Record<string, string> = {}): Record<string, string> {
	return { response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", scope: "read write admin", state: "s1", resource: `${ORIGIN}/api/mcp`, ...change };
}

async function answer(t: TestWorkspace, signedIn: Record<string, string>, params: Record<string, string>, scope = "write", approve = true) {
	const res = await t.raw("POST", "/api/oauth/authorize", { headers: { ...JSON_TYPE, ...signedIn, "x-crm-request": "1" }, body: JSON.stringify({ params, scope, approve }) });
	return { status: res.status, body: (await res.json()) as any };
}

async function token(t: TestWorkspace, form: Record<string, string>) {
	const res = await t.raw("POST", "/api/oauth/token", { body: new URLSearchParams(form) });
	return { status: res.status, body: (await res.json()) as any };
}

/** The whole way in, as an assistant and a person take it. */
async function connect(t: TestWorkspace, scope = "write") {
	const { body: client } = await register(t);
	const { verifier, challenge } = pkce();
	const signedIn = t.session();
	const approved = await answer(t, signedIn, request(client.client_id, challenge), scope);
	const back = new URL(approved.body.data.redirect);
	const form = { grant_type: "authorization_code", code: back.searchParams.get("code")!, client_id: client.client_id, redirect_uri: REDIRECT, code_verifier: verifier };
	return { client, back, form, tokens: await token(t, form) };
}

async function tools(t: TestWorkspace, bearer: string) {
	const res = await t.raw("POST", "/api/mcp", { headers: { authorization: `Bearer ${bearer}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
	return { status: res.status, names: res.status === 200 ? ((await res.json()) as any).result.tools.map((x: { name: string }) => x.name) : [] };
}

describe("OAuth for assistants", () => {
	it("leads an assistant from a 401 to a working connection", async () => {
		const t = await createWorkspace();
		const refused = await t.raw("POST", "/api/mcp", { body: "{}" });
		const metadataUrl = /resource_metadata="([^"]+)"/.exec(refused.headers.get("www-authenticate")!)![1]!;
		const resource = (await (await t.raw("GET", new URL(metadataUrl).pathname)).json()) as any;
		expect(resource).toMatchObject({ resource: `${ORIGIN}/api/mcp`, authorization_servers: [ORIGIN] });
		const server = (await (await t.raw("GET", "/.well-known/oauth-authorization-server")).json()) as any;
		expect(server).toMatchObject({ issuer: ORIGIN, registration_endpoint: `${ORIGIN}/api/oauth/register`, code_challenge_methods_supported: ["S256"] });

		const { client, back, tokens } = await connect(t);
		expect(client).toMatchObject({ client_name: "Claude", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" });
		expect([back.origin + back.pathname, back.searchParams.get("state"), back.searchParams.get("iss")]).toEqual([REDIRECT, "s1", ORIGIN]);
		expect(tokens.body).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "write" });
		const { names } = await tools(t, tokens.body.access_token);
		expect(names).toContain("entries_create");
		expect(names).not.toContain("field_create");
	});

	it("keeps a connection out of the rest of the API, and out of the app", async () => {
		const t = await createWorkspace();
		const { tokens } = await connect(t, "admin");
		const access = tokens.body.access_token;
		expect((await tools(t, access)).names).toContain("field_create");
		expect((await t.api("POST", "/tokens", { name: "more", scopes: ["admin"] }, access)).status).toBe(403);
		expect((await t.api("GET", "/entries/customers", undefined, access)).status).toBe(403);
		await expect(t.rt.people.redeem(access)).rejects.toMatchObject({ code: "INVALID_TOKEN" });
	});

	it("only registers addresses that belong to an app, and only so many", async () => {
		const t = await createWorkspace();
		for (const uri of ["javascript:alert(1)", "http://evil.test/cb", "data:text/html,x", "https://a.test/#x", "https://u:p@a.test/", "nope"]) {
			expect((await register(t, { redirect_uris: [uri] }, uri)).body.error).toBe("invalid_redirect_uri");
		}
		for (const uri of ["http://127.0.0.1/cb", "http://localhost:3000/cb", "cursor://anysphere.cursor/cb"]) expect((await register(t, { redirect_uris: [uri] }, uri)).status).toBe(201);
		expect((await register(t, { redirect_uris: [REDIRECT], client_name: "Cl\u202eaude\n" }, "x")).body.client_name).toBe("Claude");
		for (let i = 0; i < 10; i++) expect((await register(t, undefined, "9.9.9.9")).status).toBe(201);
		expect((await register(t, undefined, "9.9.9.9")).status).toBe(429);
		expect((await register(t, undefined, "8.8.8.8")).status).toBe(201);
	});

	it("shows the person nothing to approve when the request is not sound", async () => {
		const t = await createWorkspace();
		const { body: client } = await register(t);
		const signedIn = t.session();
		const { challenge } = pkce();
		const look = async (params: Record<string, string>) => (await t.raw("GET", `/api/oauth/authorize?${new URLSearchParams(params)}`, { headers: signedIn })).status;
		expect(await look(request(client.client_id, challenge))).toBe(200);
		expect(await look(request("somebody", challenge))).toBe(400);
		expect(await look(request(client.client_id, challenge, { redirect_uri: "https://assistant.test/other" }))).toBe(400);
		expect(await look(request(client.client_id, challenge, { code_challenge_method: "plain" }))).toBe(400);
		expect(await look(request(client.client_id, challenge, { resource: "https://other.crm.test/api/mcp" }))).toBe(400);
		expect((await answer(t, signedIn, request(client.client_id, challenge, { redirect_uri: "https://evil.test/" }))).status).toBe(400);
	});

	it("needs a person in the app: not a token, not another site, and no more than was asked", async () => {
		const t = await createWorkspace();
		const { body: client } = await register(t);
		const { challenge } = pkce();
		const params = request(client.client_id, challenge);
		expect((await t.api("POST", "/oauth/authorize", { params, scope: "admin", approve: true })).status).toBe(403);
		const signedIn = t.session();
		const crossSite = await t.raw("POST", "/api/oauth/authorize", { headers: { ...JSON_TYPE, ...signedIn }, body: JSON.stringify({ params, scope: "write", approve: true }) });
		expect(crossSite.status).toBe(403);
		expect((await answer(t, signedIn, { ...params, scope: "read" }, "write")).status).toBe(400);
		const denied = new URL((await answer(t, signedIn, params, "write", false)).body.data.redirect);
		expect([denied.searchParams.get("error"), denied.searchParams.get("code")]).toEqual(["access_denied", null]);

		t.rt.auth.create({ email: "m@acme.test", role: "member" });
		const member = t.session("m@acme.test");
		const seen = (await (await t.raw("GET", `/api/oauth/authorize?${new URLSearchParams(params)}`, { headers: member })).json()) as any;
		expect(seen.data.scopes).toEqual(["read", "write"]);
		for (const scope of ["schema", "admin"]) expect((await answer(t, member, params, scope)).status).toBe(400);
	});

	it("trades a code once, and only for the app that asked", async () => {
		const t = await createWorkspace();
		const { form, tokens } = await connect(t);
		expect(tokens.status).toBe(200);
		expect((await token(t, form)).body.error).toBe("invalid_grant");

		const attempt = async (change: Record<string, string>, wait = 0) => {
			const { body: client } = await register(t);
			const { verifier, challenge } = pkce();
			const back = new URL((await answer(t, t.session(), request(client.client_id, challenge))).body.data.redirect);
			t.clock.now += wait;
			return (await token(t, { grant_type: "authorization_code", code: back.searchParams.get("code")!, client_id: client.client_id, redirect_uri: REDIRECT, code_verifier: verifier, ...change })).body.error;
		};
		expect(await attempt({})).toBeUndefined();
		expect(await attempt({ code_verifier: "wrong" })).toBe("invalid_grant");
		expect(await attempt({ client_id: "other" })).toBe("invalid_grant");
		expect(await attempt({ redirect_uri: "https://assistant.test/x" })).toBe("invalid_grant");
		expect(await attempt({ resource: "https://other.test/api/mcp" })).toBe("invalid_target");
		expect(await attempt({}, 11 * 60_000)).toBe("invalid_grant");
	});

	it("refreshes, and ends the connection when an old refresh token comes back", async () => {
		const t = await createWorkspace();
		const { client, tokens } = await connect(t);
		const refresh = (refresh_token: string) => token(t, { grant_type: "refresh_token", refresh_token, client_id: client.client_id });
		t.clock.now += 2 * 3600_000;
		expect((await tools(t, tokens.body.access_token)).status).toBe(401);
		const second = await refresh(tokens.body.refresh_token);
		expect((await tools(t, second.body.access_token)).status).toBe(200);
		expect((await refresh(tokens.body.refresh_token)).body.error).toBe("invalid_grant");
		expect((await tools(t, second.body.access_token)).status).toBe(401);
	});

	it("is listed with the tokens, and stops when it is revoked or its person is disabled", async () => {
		const t = await createWorkspace();
		const listed = async () => (await t.api("GET", "/tokens")).body.data.items.filter((x: { connection: boolean }) => x.connection);
		const first = await connect(t);
		const [connection] = await listed();
		expect(connection).toMatchObject({ name: "Claude", scopes: ["write"] });
		await t.api("DELETE", `/tokens/${connection.id}`);
		expect((await tools(t, first.tokens.body.access_token)).status).toBe(401);
		expect((await token(t, { grant_type: "refresh_token", refresh_token: first.tokens.body.refresh_token, client_id: first.client.client_id })).status).toBe(400);

		const second = await connect(t);
		await t.raw("POST", "/api/oauth/revoke", { body: new URLSearchParams({ token: second.tokens.body.refresh_token }) });
		expect(await listed()).toEqual([]);

		const third = await connect(t);
		t.rt.db.run(`UPDATE _crm_users SET disabled = 1`);
		expect((await token(t, { grant_type: "refresh_token", refresh_token: third.tokens.body.refresh_token, client_id: third.client.client_id })).body.error).toBe("invalid_grant");
	});
});
