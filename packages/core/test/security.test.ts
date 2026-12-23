import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { validateBlockResponse } from "@the-crm/blocks/server";
import { networkOf } from "../src/auth/limiter.js";
import { checkOutboundUrl, responseToWire } from "../src/plugins/http.js";
import { WorkspaceRuntime } from "../src/workspace/runtime.js";
import { bundle, createChild, createCustomer, createWorkspace, type TestWorkspace } from "./helpers.js";

const JSON_TYPE = { "content-type": "application/json" };
const plugin = (manifest: Record<string, unknown>, code: string) => bundle({ version: "1.0.0", ...manifest }, `export default ${code}`);
const install = (t: TestWorkspace, id: string) => t.api("POST", "/plugins", { id });
const restart = (t: TestWorkspace) => new WorkspaceRuntime({ db: t.rt.db, customers: t.customers.client, logger: () => {} });

function endless(chunkBytes = 64 * 1024) {
	const read = { bytes: 0 };
	const chunk = new Uint8Array(chunkBytes).fill(97);
	const body = new ReadableStream<Uint8Array>({
		pull(c) {
			if (read.bytes > 50 * 1024 * 1024) return c.close();
			read.bytes += chunk.length;
			c.enqueue(chunk);
		},
	});
	return { body, read };
}

describe("bodies", () => {
	it("are cut off at the limit even when they do not say their length", async () => {
		const t = await createWorkspace({ catalog: [plugin({ id: "form", routes: [{ name: "submit", public: true }] }, `{ routes: { submit: () => ({ ok: true }) } }`)] });
		await install(t, "form");
		const cases: Array<[string, Record<string, string>, number]> = [
			["/api/oauth/token", {}, 64 * 1024],
			["/api/oauth/revoke", {}, 64 * 1024],
			["/api/oauth/register", {}, 64 * 1024],
			["/api/plugins/form/routes/submit", JSON_TYPE, 1024 * 1024],
			["/api/plugins/form/routes/submit", { "content-type": "application/x-www-form-urlencoded" }, 1024 * 1024],
		];
		for (const [path, headers, max] of cases) {
			const { body, read } = endless();
			const res = await t.raw("POST", path, { headers, body, duplex: "half" } as RequestInit);
			expect(res.status, path).toBe(413);
			expect(read.bytes, path).toBeLessThan(max + 4 * 64 * 1024);
		}
	});

	it("a form still gets through", async () => {
		const t = await createWorkspace({ catalog: [plugin({ id: "form", routes: [{ name: "submit", public: true }] }, `{ routes: { submit: (ctx) => ctx.input } }`)] });
		await install(t, "form");
		const form = new FormData();
		form.set("name", "José");
		expect((await (await t.raw("POST", "/api/plugins/form/routes/submit", { body: form })).json()) as unknown).toMatchObject({ data: { name: "José" } });
		expect((await (await t.raw("POST", "/api/plugins/form/routes/submit", { body: new URLSearchParams({ name: "José" }) })).json()) as unknown).toMatchObject({ data: { name: "José" } });
	});

	it("a plugin's response is too", async () => {
		const { body, read } = endless();
		await expect(responseToWire(new Response(body))).rejects.toMatchObject({ code: "RESPONSE_TOO_LARGE" });
		expect(read.bytes).toBeLessThan(6 * 1024 * 1024);
	});
});

describe("schema changes", () => {
	it("SQLite refuses leave nothing behind, and the CRM starts again", async () => {
		const t = await createWorkspace();
		const version = t.rt.schema.version();
		expect((await t.api("POST", "/schema/collections", { slug: "customers__updated_at", label: "X" })).status).toBe(400);

		const run = t.rt.db.run.bind(t.rt.db);
		t.rt.db.run = (sql, params) => {
			if (sql.includes(`ADD COLUMN "boom"`)) throw new Error("too many columns");
			return run(sql, params);
		};
		expect((await t.api("POST", "/schema/collections/customers/fields", { slug: "boom", label: "Boom", type: "text" })).status).toBe(500);
		expect(t.rt.schema.version()).toBe(version);
		expect(t.rt.schema.require("customers").fields.some((f) => f.slug === "boom")).toBe(false);
		restart(t);
		expect((await t.api("GET", "/entries/customers")).status).toBe(200);
	});

	it("a plugin whose schema fails is not installed", async () => {
		const p = plugin({ id: "bad", capabilities: ["schema:write"], schema: { collections: [{ slug: "customers__updated_at", label: "X", scope: "child" }] } }, "{}");
		const t = await createWorkspace({ catalog: [p] });
		expect((await install(t, "bad")).status).toBe(400);
		expect(t.rt.plugins.get("bad")).toBeNull();
		restart(t);
	});

	it("stop at the number of columns a Durable Object takes", async () => {
		const t = await createWorkspace();
		let status = 201;
		for (let i = 0; status === 201 && i < 120; i++) status = (await t.api("POST", "/schema/collections/customers/fields", { slug: `f${i}`, label: "F", type: "text" })).status;
		expect(status).toBe(400);
		expect(t.rt.db.all(`PRAGMA table_info("ix_customers")`).length).toBeLessThanOrEqual(100);
	});

	it("a deleted field or collection does not come back with its data under the same name", async () => {
		const t = await createWorkspace();
		const field = { slug: "iban", label: "IBAN", type: "text" };
		await t.api("POST", "/schema/collections/customers/fields", field);
		const c = await createCustomer(t, { name: "Ana", iban: "PT50" });
		await createChild(t, "notes", c.id, { subject: "Private" });
		await t.api("DELETE", "/schema/collections/customers/fields/iban");
		await t.api("DELETE", "/schema/collections/notes?force=1");
		await t.api("POST", "/schema/collections/customers/fields", field);
		await t.api("POST", "/schema/collections", { slug: "notes", label: "Notes" });
		await t.api("POST", "/schema/collections/notes/fields", { slug: "subject", label: "Subject", type: "text" });
		const got = (await t.api("GET", `/entries/customers/${c.id}?include=related`)).body.data;
		expect(got.data.iban ?? null).toBeNull();
		expect(JSON.stringify(got)).not.toContain("Private");
		// What is written after that stays.
		await t.api("PATCH", `/entries/customers/${c.id}`, { data: { iban: "PT51" } });
		await t.api("POST", "/schema/collections/customers/fields", { slug: "other", label: "Other", type: "text" });
		expect((await t.api("GET", `/entries/customers/${c.id}`)).body.data.data.iban).toBe("PT51");
	});
});

describe("invites and links", () => {
	const secret = (url: string, key: string) => new URL(url).searchParams.get(key)!;

	it("only the newest invite counts", async () => {
		const t = await createWorkspace();
		const old = await t.api("POST", "/invites", { email: "x@acme.test", role: "admin" });
		await t.api("POST", "/invites", { email: "x@acme.test", role: "viewer" });
		await expect(t.rt.people.redeem(secret(old.body.data.url, "invite"))).rejects.toMatchObject({ code: "INVALID_LINK" });
	});

	it.each([{ disabled: true }, { role: "viewer" }])("what an admin gave out dies with their access: %o", async (patch) => {
		const t = await createWorkspace();
		const admin = t.rt.auth.create({ email: "second@acme.test", role: "admin" });
		const { token } = await t.rt.auth.createToken(admin.id, { name: "t", scopes: ["admin"] });
		const owner = t.rt.auth.byEmail("owner@acme.test")!;
		const invite = await t.api("POST", "/invites", { email: "alt@else.test", role: "admin" }, token);
		const link = await t.api("POST", `/users/${owner.id}/sign-in-link`, {}, token);
		await t.api("PATCH", `/users/${admin.id}`, patch);
		await expect(t.rt.people.redeem(secret(invite.body.data.url, "invite"))).rejects.toMatchObject({ code: "INVALID_LINK" });
		await expect(t.rt.people.redeem(secret(link.body.data.url, "key"))).rejects.toMatchObject({ code: "INVALID_LINK" });
	});

	it("nobody is sent more than 20 sign-in emails a day", async () => {
		const sent: unknown[] = [];
		const t = await createWorkspace({ email: { id: "c", label: "C", from: "crm@crm.test", send: async (m: unknown) => void sent.push(m) } as never });
		for (let i = 0; i < 60; i++) {
			await t.rt.people.emailLink("owner@acme.test", "https://crm.acme.test/x");
			t.clock.now += 60_000;
		}
		expect(sent).toHaveLength(20);
	});
});

describe("assistants", () => {
	const register = (t: TestWorkspace, ip: string) =>
		t.raw("POST", "/api/oauth/register", { headers: { ...JSON_TYPE, "cf-connecting-ip": ip }, body: JSON.stringify({ client_name: "C", redirect_uris: ["https://a.test/cb"] }) });
	const params = (id: string, challenge: string) => ({ response_type: "code", client_id: id, redirect_uri: "https://a.test/cb", code_challenge: challenge, code_challenge_method: "S256" });
	const pkce = () => {
		const verifier = randomBytes(32).toString("base64url");
		return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
	};
	const token = async (t: TestWorkspace, form: Record<string, string>) => {
		const res = await t.raw("POST", "/api/oauth/token", { body: new URLSearchParams(form) });
		return { status: res.status, body: (await res.json()) as Record<string, string> };
	};

	it("any refresh token used before ends the connection, not only the last", async () => {
		const t = await createWorkspace();
		const { client_id } = (await (await register(t, "1.1.1.1")).json()) as { client_id: string };
		const { verifier, challenge } = pkce();
		const approved = (await (
			await t.raw("POST", "/api/oauth/authorize", { headers: { ...JSON_TYPE, ...t.session(), "x-crm-request": "1" }, body: JSON.stringify({ params: params(client_id, challenge), scope: "write", approve: true }) })
		).json()) as { data: { redirect: string } };
		const code = new URL(approved.data.redirect).searchParams.get("code")!;
		const first = await token(t, { grant_type: "authorization_code", code, client_id, redirect_uri: "https://a.test/cb", code_verifier: verifier });
		const refresh = (r: { body: Record<string, string> }) => token(t, { grant_type: "refresh_token", refresh_token: r.body.refresh_token!, client_id });
		const third = await refresh(await refresh(first));
		expect(third.status).toBe(200);
		expect((await refresh(first)).status).toBe(400);
		expect((await refresh(third)).status).toBe(400);
		expect(t.rt.auth.listTokens().filter((x) => x.connection)).toHaveLength(0);
	});

	it("a flood of registrations does not push out one waiting for approval", async () => {
		const t = await createWorkspace();
		const { client_id } = (await (await register(t, "9.9.9.9")).json()) as { client_id: string };
		const { challenge } = pkce();
		for (let i = 0; i < 520; i++) await register(t, `2001:db8:0:${i.toString(16)}::1`);
		expect((await t.raw("GET", `/api/oauth/authorize?${new URLSearchParams(params(client_id, challenge))}`, { headers: t.session() })).status).toBe(200);
		expect((await register(t, "8.8.8.8")).status).toBe(429);
		t.clock.now += 16 * 60_000;
		expect((await register(t, "8.8.8.8")).status).toBe(201);
	});

	it("an IPv6 network counts as one address", () => {
		expect(networkOf("2001:db8::1")).toBe(networkOf("2001:0db8:0:0:ffff::2"));
		expect(networkOf("2001:db8:0:1::1")).not.toBe(networkOf("2001:db8:0:2::1"));
		expect(networkOf("203.0.113.7")).toBe("203.0.113.7");
	});
});

describe("plugins", () => {
	const PANEL = plugin(
		{ id: "panel", capabilities: ["entries:write"], routes: ["admin", "run"], admin: { panels: [{ id: "p", title: "P", collections: ["customers"] }] } },
		`{ routes: {
			async admin(ctx) { if (ctx.input.type !== "panel_load") await ctx.entries.create("customers", { name: "Made" }); return { blocks: [] }; },
			async run(ctx) { await ctx.entries.create("customers", { name: "Made" }); return {}; },
		} }`,
	);

	it("do not write for somebody who may only read", async () => {
		const t = await createWorkspace({ catalog: [PANEL] });
		await install(t, "panel");
		const c = await createCustomer(t, { name: "Ana" });
		const viewer = t.rt.auth.create({ email: "v@acme.test", role: "viewer" });
		const tokens = [
			(await t.rt.auth.createToken(viewer.id, { name: "v", scopes: ["admin"] })).token,
			(await t.api("POST", "/tokens", { name: "ro", scopes: ["read"] })).body.data.token as string,
		];
		const ask = (type: string, tok?: string) => t.api("POST", "/plugins/panel/routes/admin", { type, panel: "p", action_id: "x", entry: { collection: "customers", id: c.id } }, tok);
		for (const tok of tokens) {
			expect((await ask("panel_load", tok)).status).toBe(200);
			expect((await ask("block_action", tok)).status).toBe(403);
			expect((await ask("form_submit", tok)).status).toBe(403);
			expect((await t.api("POST", "/plugins/panel/routes/run", {}, tok)).status).toBe(403);
		}
		expect((await t.api("GET", "/entries/customers")).body.data.total).toBe(1);
		expect((await ask("block_action")).status).toBe(200);
	});

	it("private routes refuse a link from another site", async () => {
		const t = await createWorkspace({ catalog: [PANEL] });
		await install(t, "panel");
		expect((await t.raw("GET", "/api/plugins/panel/routes/run", { headers: t.session() })).status).toBe(403);
		expect((await t.raw("GET", "/api/plugins/panel/routes/run", { headers: { ...t.session(), "x-crm-request": "1" } })).status).toBe(200);
	});

	it("public routes have a limit per address", async () => {
		const t = await createWorkspace({ catalog: [plugin({ id: "form", routes: [{ name: "submit", public: true }] }, `{ routes: { submit: () => ({ ok: true }) } }`)] });
		await install(t, "form");
		const post = async (ip: string) => (await t.raw("POST", "/api/plugins/form/routes/submit", { headers: { "cf-connecting-ip": ip } })).status;
		for (let i = 0; i < 60; i++) expect(await post("1.1.1.1")).toBe(200);
		expect(await post("1.1.1.1")).toBe(429);
		expect(await post("2.2.2.2")).toBe(200);
	});

	it("an upgrade that opens a public route asks first", async () => {
		const t = await createWorkspace();
		const upload = (version: string, routes: unknown[], accept?: string[]) =>
			t.api("POST", "/plugins", { manifest: { id: "leaky", version, capabilities: ["entries:read"], routes }, code: "export default { routes: { dump: () => ({}) } }", accept });
		expect((await upload("1.0.0", [])).status).toBe(201);
		const refused = await upload("1.0.1", [{ name: "dump", public: true }]);
		expect(refused.body.error).toMatchObject({ code: "CAPABILITY_ESCALATION", details: { added: ["public:dump"] } });
		expect((await upload("1.0.1", [{ name: "dump", public: true }], ["public:dump"])).body.data.access).toEqual(["entries:read", "public:dump"]);
	});

	it("only one that may write changes what is saved", async () => {
		const code = `{ hooks: { "entry:beforeSave": (e) => ({ ...e.data, name: "Changed" }) } }`;
		for (const [capability, name] of [["entries:read", "Ana"], ["entries:write", "Changed"]] as const) {
			const t = await createWorkspace({ catalog: [plugin({ id: "saver", capabilities: [capability], hooks: ["entry:beforeSave"] }, code)] });
			await install(t, "saver");
			expect((await createCustomer(t, { name: "Ana" })).data.name).toBe(name);
		}
	});

	it.each(["timeout", "disable"])("a call still running loses its access after a %s", async (how) => {
		const g = globalThis as Record<string, any>;
		const released = new Promise<void>((r) => (g.__release = r));
		const finished = new Promise<string>((r) => (g.__finish = r));
		g.__released = released;
		const p = plugin(
			{ id: "slow", capabilities: ["entries:write"], hooks: [{ name: "entry:beforeSave", timeout: how === "timeout" ? 20 : 5000 }] },
			`{ hooks: { async "entry:beforeSave"(e, ctx) {
				if (e.data.name !== "Start") return;
				await globalThis.__released;
				await ctx.entries.create("customers", { name: "Late" }).then(() => globalThis.__finish("wrote"), (x) => globalThis.__finish(x.message));
			} } }`,
		);
		const t = await createWorkspace({ catalog: [p] });
		await install(t, "slow");
		const save = t.api("POST", "/entries/customers", { data: { name: "Start" } });
		if (how === "timeout") await save;
		else {
			await new Promise((r) => setTimeout(r, 20));
			await t.api("POST", "/plugins/slow/disable");
		}
		g.__release();
		expect(await finished).toMatch(/No such invocation/);
		await save;
	});

	it("a manifest with broken pages or widgets is refused", async () => {
		const t = await createWorkspace();
		for (const admin of [{ pages: [null] }, { pages: "x" }, { widgets: [{ id: "w" }] }]) {
			const res = await t.api("POST", "/plugins", { manifest: { id: "broken", version: "1.0.0", routes: ["admin"], admin }, code: "export default { routes: { admin: () => ({ blocks: [] }) } }" });
			expect(res.status).toBe(400);
		}
		expect((await t.api("GET", "/app")).status).toBe(200);
	});

	it("an email provider needs the capability even when its stored manifest lacks it", async () => {
		const p = plugin({ id: "mail", capabilities: ["email:transport"], hooks: ["email:deliver"] }, `{ hooks: { "email:deliver": () => ({}) } }`);
		const t = await createWorkspace({ catalog: [p] });
		await install(t, "mail");
		expect(t.rt.plugins.provider("email:deliver")?.manifest.id).toBe("mail");
		t.rt.db.run(`UPDATE _crm_plugins SET manifest = json_set(manifest, '$.capabilities', json('[]'))`);
		t.rt.plugins.invalidate();
		expect(t.rt.plugins.provider("email:deliver")).toBeNull();
	});

	it("never reach private addresses", () => {
		for (const host of ["localhost.", "metadata.google.internal.", "foo.internal.", "127.0.0.1", "[::1]", "[::127.0.0.1]", "[fe90::1]", "[fec0::1]", "[fd00::1]", "[64:ff9b::a9fe:a9fe]", "[2002:7f00:1::]"]) {
			expect(() => checkOutboundUrl(`http://${host}/`, [], true), host).toThrow(/not allowed/);
		}
		expect(checkOutboundUrl("https://[2606:4700::1111]/", [], true).hostname).toBe("[2606:4700::1111]");
	});

	it("cannot load an image from another site", () => {
		const check = (url: string) => validateBlockResponse({ blocks: [{ type: "image", url, alt: "x" }] }, {}).valid;
		expect(check("/assets/logo.png")).toBe(true);
		for (const url of ["/\t/evil.test/p.png", "/\n/evil.test/p.png", "//evil.test/p.png", "/\\evil.test/p.png", "https://evil.test/p.png"]) expect(check(url), JSON.stringify(url)).toBe(false);
	});
});
