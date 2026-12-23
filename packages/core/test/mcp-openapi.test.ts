import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { definePlugin, validateManifest } from "../src/plugins/define.js";
import { MAX_DESCRIPTION } from "../src/api/codemode.js";
import { localCodeRunner } from "../src/testing/node-sqlite.js";
import { createChild, createCustomer, createWorkspace, type TestWorkspace } from "./helpers.js";

const seen: unknown[] = [];

const dunning = definePlugin({
	id: "dunning",
	version: "1.0.0",
	capabilities: ["entries:write"],
	hooks: { "entry:afterSave": (event) => void seen.push(event.origin) },
	routes: {
		admin: () => ({ blocks: [] }),
		remind: {
			permission: "entries:write",
			handler: async (ctx) => {
				const { invoiceId } = ctx.input as { invoiceId: string };
				if (invoiceId === "bad") return { wrong: true };
				const invoice = await ctx.entries!.get("invoices", invoiceId);
				if (!invoice) throw Object.assign(new Error("No such invoice"), { status: 404 });
				return { by: ctx.user!.email, invoice: invoice.title };
			},
		},
	},
	mcp: {
		tools: [
			{
				name: "remind",
				description: "Remind a customer of an invoice",
				route: "remind",
				destructive: false,
				inputSchema: { type: "object", properties: { invoiceId: { type: "string" } }, required: ["invoiceId"], additionalProperties: false },
				outputSchema: { type: "object", properties: { by: { type: "string" }, invoice: { type: "string" } }, required: ["by", "invoice"] },
			},
		],
	},
});

async function rpc(t: TestWorkspace, method: string, params?: unknown, token = t.token) {
	const res = await t.raw("POST", "/api/mcp", {
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
	});
	expect(res.status).toBe(200);
	return (await res.json()) as { id: number; result?: any; error?: { code: number; message: string } };
}

async function tool(t: TestWorkspace, name: string, args: unknown = {}, token = t.token) {
	const { result, error } = await rpc(t, "tools/call", { name, arguments: args }, token);
	if (error) return { rpcError: error, text: "", data: null as any };
	const text = result.content[0].text as string;
	return { isError: result.isError === true, text, data: result.isError ? null : JSON.parse(text), structured: result.structuredContent };
}

const scoped = async (t: TestWorkspace, scopes: string[]) => (await t.api("POST", "/tokens", { name: scopes.join(), scopes })).body.data.token as string;
const names = async (t: TestWorkspace, token?: string) => (await rpc(t, "tools/list", {}, token)).result.tools.map((x: { name: string }) => x.name) as string[];

describe("MCP without a place to run code", () => {
	it("speaks the protocol without a session, to signed-in callers only", async () => {
		const t = await createWorkspace();
		const init = await rpc(t, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
		expect(init.result).toMatchObject({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "the-crm", title: "Acme" } });
		expect((await rpc(t, "initialize", { protocolVersion: "1999-01-01" })).result.protocolVersion).toBe("2025-11-25");
		expect((await rpc(t, "resources/list")).error!.code).toBe(-32601);

		const headers = { authorization: `Bearer ${t.token}` };
		const note = await t.raw("POST", "/api/mcp", { headers, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
		expect([note.status, await note.text()]).toEqual([202, ""]);
		expect((await t.raw("POST", "/api/mcp", { headers, body: "{nope" })).status).toBe(400);
		expect((await t.raw("GET", "/api/mcp", { headers })).status).toBe(405);
		const stranger = await t.raw("POST", "/api/mcp", { body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
		expect([stranger.status, stranger.headers.get("www-authenticate")]).toEqual([401, 'Bearer resource_metadata="https://crm.acme.test/.well-known/oauth-protected-resource/api/mcp"']);
	});

	it("lets an assistant find, read, change and remove entries, with the API's own checks", async () => {
		const t = await createWorkspace();
		const schema = await tool(t, "schema_get", { collection: "invoices" });
		expect(schema.data.scope).toBe("child");
		expect(schema.data.data.properties.state.enum).toContain("overdue");

		const customer = (await tool(t, "entries_create", { collection: "customers", data: { name: "Globex" } })).data;
		expect(customer.createdBy).toBeTruthy();
		await tool(t, "entries_create", { collection: "invoices", customerId: customer.id, data: { number: "FT 1", state: "overdue", total: 50 } });
		await tool(t, "entries_create", { collection: "invoices", customerId: customer.id, data: { number: "FT 2", state: "paid", total: 70 } });
		const overdue = await tool(t, "entries_list", { collection: "invoices", filter: { state: "overdue" } });
		expect(overdue.data.items.map((i: { title: string }) => i.title)).toEqual(["FT 1"]);
		expect((await tool(t, "search", { q: "globex" })).data.items[0].id).toBe(customer.id);
		expect((await tool(t, "customer_timeline", { customerId: customer.id })).isError).toBe(false);

		await tool(t, "entries_update", { collection: "customers", id: customer.id, data: { name: "Globex SA" }, version: customer.version });
		const stale = await tool(t, "entries_update", { collection: "customers", id: customer.id, data: { name: "Lost" }, version: customer.version });
		expect([stale.isError, stale.text]).toEqual([true, expect.stringContaining("CONFLICT")]);
		const invalid = await tool(t, "entries_create", { collection: "invoices", customerId: customer.id, data: { number: "FT 3", state: "nonsense" } });
		expect(invalid.text).toContain('"path":"state"');

		expect((await tool(t, "entries_trash", { collection: "customers", id: customer.id })).data).toEqual({ deleted: true });
		expect((await tool(t, "entries_restore", { collection: "customers", id: customer.id })).data.data.name).toBe("Globex SA");
	});

	it("offers and runs only what the token allows", async () => {
		const t = await createWorkspace({ catalog: [dunning] });
		await t.api("POST", "/plugins", { id: "dunning" });
		const customer = await createCustomer(t, { name: "Ana" });
		const read = await scoped(t, ["read"]);
		const write = await scoped(t, ["write"]);
		expect(await names(t, read)).toEqual(["schema_get", "search", "entries_list", "entries_get", "entries_alerts", "customer_timeline", "dashboard", "settings_get"]);
		expect(await names(t, write)).toContain("dunning__remind");
		expect(await names(t, write)).not.toContain("field_create");
		expect((await tool(t, "entries_trash", { collection: "customers", id: customer.id }, read)).rpcError!.message).toBe("Unknown tool: entries_trash");
		expect((await t.api("GET", `/entries/customers/${customer.id}`)).status).toBe(200);
	});

	it("cannot be steered to another path by an argument", async () => {
		const t = await createWorkspace();
		const out = await tool(t, "entries_update", { collection: "..", id: "settings", data: {} });
		expect(out.text).toContain("collection: Must be one of");
		expect((await tool(t, "entries_get", { collection: "customers", id: "../../tokens" })).text).toContain("NOT_FOUND");
		expect((await tool(t, "plugin_uninstall", { id: "x/../../users" })).isError).toBe(true);
	});

	it("tells plugins an assistant made the change", async () => {
		const t = await createWorkspace({ catalog: [dunning] });
		await t.api("POST", "/plugins", { id: "dunning" });
		seen.length = 0;
		await tool(t, "entries_create", { collection: "customers", data: { name: "By assistant" } });
		await createCustomer(t, { name: "By hand" });
		await t.rt.tick();
		expect(seen).toEqual([
			{ source: "api", userId: expect.any(String), via: "mcp" },
			{ source: "api", userId: expect.any(String) },
		]);
	});

	it("runs plugins' tools, checking what goes in and what comes out", async () => {
		const t = await createWorkspace({ catalog: [dunning] });
		await t.api("POST", "/plugins", { id: "dunning" });
		const customer = await createCustomer(t, { name: "Ana" });
		const invoice = await createChild(t, "invoices", customer.id, { number: "FT 9", state: "issued", total: 10 });
		const good = await tool(t, "dunning__remind", { invoiceId: invoice.id });
		expect(good.structured).toEqual({ by: "owner@acme.test", invoice: "FT 9" });
		expect((await tool(t, "dunning__remind", {})).text).toContain("invoiceId: Required");
		expect((await tool(t, "dunning__remind", { invoiceId: "none" })).text).toContain("No such invoice");
		expect((await tool(t, "dunning__remind", { invoiceId: "bad" })).text).toContain("INVALID_PLUGIN_OUTPUT");
		await t.api("POST", "/plugins/dunning/disable");
		expect(await names(t)).not.toContain("dunning__remind");
	});

	it("refuses manifests whose tools are unsafe or unclear", () => {
		const base = { id: "x-tools", version: "1.0.0", routes: ["admin", { name: "open", public: true }, "quiet", { name: "go", permission: "entries:write" }] };
		const good = { name: "go", description: "Goes", route: "go", destructive: false, inputSchema: { type: "object" } };
		const check = (change: object) => () => validateManifest({ ...base, mcp: { tools: [{ ...good, ...change }] } });
		expect(check({})().mcp.tools).toEqual([good]);
		expect(check({ route: "admin" })).toThrow(/private route/);
		expect(check({ route: "open" })).toThrow(/private route/);
		expect(check({ route: "quiet" })).toThrow(/must declare its permission/);
		expect(check({ destructive: undefined })).toThrow(/destructive/);
		expect(check({ inputSchema: { type: "string" } })).toThrow(/type "object"/);
		expect(check({ inputSchema: { type: "object", properties: { a: { type: "string", pattern: "x" } } } })).toThrow(/uses "pattern", which is not supported/);
	});
});

describe("Code Mode", () => {
	const workspace = (catalog = [dunning]) => createWorkspace({ catalog, codeRunner: localCodeRunner() });
	const run = async (t: TestWorkspace, code: string, token = t.token) => {
		const { result } = await rpc(t, "tools/call", { name: "codemode", arguments: { code } }, token);
		const text = result.content[0].text as string;
		return { isError: result.isError === true, text, data: result.isError ? null : (JSON.parse(text.split("\n\nConsole:")[0]!) as any) };
	};

	it("offers one tool, whose description stays small in a big workspace", async () => {
		const t = await workspace();
		await t.api("POST", "/plugins", { id: "dunning" });
		for (let i = 0; i < 120; i++) await t.api("POST", "/schema/collections", { slug: `extra_${i}`, label: `Extra things number ${i}`, labelSingular: "Extra" });
		const { tools } = (await rpc(t, "tools/list")).result;
		expect(tools.map((x: any) => x.name)).toEqual(["codemode"]);
		expect(tools[0].description.length).toBeLessThanOrEqual(MAX_DESCRIPTION);
		for (const text of ["entries_list", "field_delete*", "dunning__remind*", "customers (", "more (codemode.search)"]) expect(tools[0].description).toContain(text);
		expect((await rpc(t, "tools/call", { name: "entries_list", arguments: { collection: "customers" } })).error!.message).toBe("Unknown tool: entries_list");
	});

	it("finds functions and collections, and describes them as types", async () => {
		const t = await workspace();
		await t.api("PATCH", "/schema/collections/invoices", { label: "Faturação" });
		const found = await run(t, `return [await codemode.search("faturacao"), await codemode.search("trash")]`);
		expect(found.data[0].results[0].path).toBe("collection.invoices");
		expect(found.data[1].results.slice(0, 1)[0]).toMatchObject({ path: "crm.entries_trash", effect: "destructive" });
		const [list, invoices] = (await run(t, `return await Promise.all(["crm.entries_list", "collection.invoices"].map((p) => codemode.describe(p)))`)).data;
		expect(list).toContain("crm.entries_list(input: {");
		expect(list).toContain("Promise<{ items: Entry[]; total: number; nextCursor?: string }>");
		expect(list).toContain("type Entry = {");
		expect(invoices).toMatch(/state\??: .*"overdue"/);
		expect((await run(t, `return codemode.describe("crm.nope")`)).text).toContain('Nothing is called "crm.nope"');
	});

	it("describes an answer for every function of its own", async () => {
		const t = await workspace([]);
		const all = (await run(t, `const { results } = await codemode.search(""); return codemode.describe(results.filter((r) => r.path.startsWith("crm.")).map((r) => r.path))`)).data as string;
		expect(all).toContain("crm.plugin_uninstall(");
		expect(all).not.toContain("Promise<unknown>");
	});

	it("does several things in one run, even filling a collection it just made", async () => {
		const t = await workspace();
		await t.api("POST", "/plugins", { id: "dunning" });
		const out = await run(
			t,
			`const c = await crm.entries_create({ collection: "customers", data: { name: "Globex" } });
			await crm.collection_create({ slug: "visits", label: "Visits", labelSingular: "Visit" });
			await crm.field_create({ collection: "visits", slug: "place", label: "Place", type: "text" });
			const v = await crm.entries_create({ collection: "visits", customerId: c.id, data: { place: "Porto" } });
			const i = await crm.entries_create({ collection: "invoices", customerId: c.id, data: { number: "FT 1", state: "issued", total: 5 } });
			console.log("made", v.collection);
			return { place: v.data.place, reminded: await crm.dunning__remind({ invoiceId: i.id }) };`,
		);
		expect(out.data).toEqual({ place: "Porto", reminded: { by: "owner@acme.test", invoice: "FT 1" } });
		expect(out.text).toContain("Console:\nmade visits");
	});

	it("says what went wrong, and what was already changed", async () => {
		const t = await workspace();
		const failed = await run(t, `await crm.entries_create({ collection: "customers", data: { name: "Kept" } }); await crm.entries_create({ collection: "customers", data: {} })`);
		expect(failed.isError).toBe(true);
		expect(failed.text).toMatch(/^VALIDATION_ERROR: .*name[^]*Already done, and not undone: crm\.entries_create ×1/);
		expect((await run(t, `try { await crm.entries_get({ collection: "customers", id: "../../tokens" }) } catch (e) { return e.message }`)).data).toContain("NOT_FOUND");
		expect((await run(t, "")).text).toContain("code: Required");
	});

	it("answers related entries where describe says", async () => {
		const t = await workspace();
		const customer = await createCustomer(t, { name: "Ana" });
		const invoice = await createChild(t, "invoices", customer.id, { number: "FT 1", state: "issued", total: 1 });
		const got = await run(t, `return (await crm.entries_get({ collection: "invoices", id: "${invoice.id}", related: true })).related.customers.items[0].title`);
		expect(got.data).toBe("Ana");
	});

	it("gives a connection only what it may use", async () => {
		const t = await workspace();
		const read = await scoped(t, ["read"]);
		const hints = async (token: string) => (await rpc(t, "tools/list", {}, token)).result.tools[0].annotations;
		expect(await hints(read)).toMatchObject({ readOnlyHint: true, destructiveHint: false });
		expect(await hints(await scoped(t, ["write"]))).toMatchObject({ readOnlyHint: false, destructiveHint: true });
		expect((await run(t, `return crm.entries_create({ collection: "customers", data: { name: "No" } })`, read)).isError).toBe(true);
		expect((await run(t, `return (await codemode.search("create")).results.filter((r) => r.effect === "write")`, read)).data).toEqual([]);
	});

	it("stops code that calls too often, or goes on after its answer", async () => {
		const t = await workspace();
		expect((await run(t, `for (let i = 0; i < 300; i++) await crm.settings_get({})`)).text).toContain("TOO_MANY_CALLS");
		await run(t, `setTimeout(() => crm.entries_create({ collection: "customers", data: { name: "Late" } }).catch(() => {}), 20); return 1`);
		await new Promise((resolve) => setTimeout(resolve, 60));
		expect((await t.api("GET", "/entries/customers?q=late")).body.data.total).toBe(0);
	});
});

describe("/api/connect", () => {
	it("serves the API to tokens, and nothing that hands out access", async () => {
		const t = await createWorkspace({ catalog: [dunning] });
		await t.api("POST", "/plugins", { id: "dunning" });
		seen.length = 0;
		const made = await t.api("POST", "/connect/entries/customers", { data: { name: "Ana" } });
		expect(made.status).toBe(201);
		await t.rt.tick();
		expect(seen).toEqual([{ source: "api", userId: expect.any(String), via: "connect" }]);
		expect((await t.api("GET", "/connect/schema/collections/invoices")).body.data).toMatchObject({ slug: "invoices", input: { type: "object" } });
		for (const path of ["tokens", "users", "invites", "plugins", "app", "account", "email", "mcp", "oauth/authorize", "connect/entries/customers", "%74okens", ""]) {
			expect(`${path} ${(await t.api("GET", `/connect/${path}`)).status}`).toBe(`${path} 404`);
		}
		expect((await t.api("POST", "/connect/tokens", { name: "x", scopes: ["admin"] })).status).toBe(404);
	});

	it("lets the schema scope change the structure and settings, and nothing beyond", async () => {
		const t = await createWorkspace();
		const [write, schema] = [await scoped(t, ["write"]), await scoped(t, ["schema"])];
		const visits = { slug: "visits", label: "Visits", labelSingular: "Visit" };
		const status = async (token: string, method: string, path: string, body?: object) => (await t.api(method, path, body, token)).status;
		expect(await status(write, "POST", "/connect/schema/collections", visits)).toBe(403);
		expect(await status(write, "PATCH", "/connect/settings", { currency: "USD" })).toBe(403);
		expect(await status(schema, "POST", "/connect/schema/collections", visits)).toBe(201);
		expect(await status(schema, "POST", "/connect/schema/collections/visits/fields", { slug: "place", label: "Place", type: "text" })).toBe(201);
		expect(await status(schema, "PATCH", "/connect/schema/collections/visits/fields/place", { label: "Where" })).toBe(200);
		expect(await status(schema, "PATCH", "/connect/settings", { currency: "USD" })).toBe(200);
		expect(await status(schema, "POST", "/connect/entries/customers", { data: { name: "Ana" } })).toBe(201);
		for (const path of ["/email", "/users", "/tokens", "/plugins"]) expect(`${path} ${await status(schema, "GET", path)}`).toBe(`${path} 403`);

		const member = t.rt.auth.create({ email: "m@acme.test", role: "member" });
		const { token } = await t.rt.auth.createToken(member.id, { name: "m", scopes: ["schema"] });
		expect(await status(token, "DELETE", "/connect/schema/collections/visits")).toBe(403);
	});

	it("never takes a session", async () => {
		const t = await createWorkspace();
		const headers = { ...t.session(), "x-crm-request": "1" };
		expect((await t.raw("GET", "/api/entries/customers", { headers })).status).toBe(200);
		expect((await t.raw("GET", "/api/connect/entries/customers", { headers })).status).toBe(401);
	});

	it("lists and runs plugins' tools with their checks", async () => {
		const t = await createWorkspace({ catalog: [dunning] });
		await t.api("POST", "/plugins", { id: "dunning" });
		const customer = await createCustomer(t, { name: "Ana" });
		const invoice = await createChild(t, "invoices", customer.id, { number: "FT 9", state: "issued", total: 10 });
		const read = await scoped(t, ["read"]);
		expect((await t.api("GET", "/connect/tools")).body.data.items).toMatchObject([{ name: "dunning__remind", effect: "write", inputSchema: { required: ["invoiceId"] } }]);
		expect((await t.api("GET", "/connect/tools", undefined, read)).body.data.items).toEqual([]);
		expect((await t.api("POST", "/connect/tools/dunning__remind", { invoiceId: invoice.id })).body.data).toEqual({ by: "owner@acme.test", invoice: "FT 9" });
		const refused = async (body: object, token?: string) => { const r = await t.api("POST", "/connect/tools/dunning__remind", body, token); return [r.status, r.body.error.code]; };
		expect(await refused({})).toEqual([400, "VALIDATION_ERROR"]);
		expect((await refused({ invoiceId: "none" }))[0]).toBe(404);
		expect(await refused({ invoiceId: invoice.id }, read)).toEqual([404, "TOOL_NOT_FOUND"]);
	});
});

describe("OpenAPI", () => {
	const document = async (t: TestWorkspace) => (await (await t.raw("GET", "/api/openapi.json", { headers: { authorization: `Bearer ${t.token}` } })).json()) as any;

	it("describes the workspace's own collections and plugin routes, and follows schema changes", async () => {
		const t = await createWorkspace({ catalog: [dunning] });
		await t.api("POST", "/plugins", { id: "dunning" });
		const before = await document(t);
		expect(before.openapi).toBe("3.1.0");
		expect(before.servers).toEqual([{ url: "https://crm.acme.test/api" }]);
		expect(before.paths["/plugins/dunning/routes/remind"].post.requestBody.content["application/json"].schema.required).toEqual(["invoiceId"]);
		expect(before.paths["/plugins/dunning/routes/admin"]).toBeUndefined();

		await t.api("POST", "/schema/collections/invoices/fields", { slug: "channel", label: "Channel", type: "select", options: ["web", "shop"], required: true });
		const after = await document(t);
		expect(Number(after.info.version)).toBeGreaterThan(Number(before.info.version));
		expect(after.components.schemas.invoices_Create.properties.channel).toEqual({ type: "string", enum: ["web", "shop"], description: "Channel." });
		expect(after.components.schemas.invoices_Create.required).toContain("channel");
		expect(after.components.schemas.invoices_Update.required).toBeUndefined();

		expect((await t.raw("GET", "/api/openapi.json")).status).toBe(401);
	});

	it("has unique operation ids and no dangling references", async () => {
		const doc = await document(await createWorkspace({ catalog: [dunning] }));
		const ids = Object.values(doc.paths).flatMap((p: any) => Object.values(p).map((op: any) => op.operationId));
		expect(new Set(ids).size).toBe(ids.length);
		for (const [, name] of JSON.stringify(doc).matchAll(/"\$ref":"#\/components\/schemas\/([^"]+)"/g)) expect(doc.components.schemas).toHaveProperty([name!]);
	});

	it("lists the operations docs/api.md lists, and the router serves each", async () => {
		const t = await createWorkspace({ email: { id: "test", label: "Test", from: "crm@crm.test", send: async () => {} } });
		const doc = await document(t);
		const spec = new Set(Object.entries(doc.paths).flatMap(([path, ops]: [string, any]) => Object.keys(ops).map((m) => `${m.toUpperCase()} ${path.replace(/\{\w+\}/g, ":x")}`)));

		const documented = new Set<string>();
		for (const line of readFileSync(new URL("../../../docs/api.md", import.meta.url), "utf8").split("\n")) {
			const row = /^\| ((?:GET|POST|PATCH|DELETE)(?: \/ (?:GET|POST|PATCH|DELETE))*) \| `\/api([^`?]+)/.exec(line);
			if (!row) continue;
			const path = row[2]!;
			// The timeline is only for customers, and downloads for collections with files, which the template has none of.
			const slugs = path.endsWith("/timeline") ? ["customers"] : path.includes("/files/") ? [] : t.rt.schema.list().map((c) => c.slug);
			for (const method of row[1]!.split(" / ")) {
				for (const p of path.startsWith("/entries/:collection") ? slugs.map((s) => path.replace(":collection", s)) : [path]) documented.add(`${method} ${p.replace(/:\w+/g, ":x")}`);
			}
		}
		documented.add("POST /import");
		expect([...spec].sort()).toEqual([...documented].sort());

		for (const operation of spec) {
			const [method, path] = operation.split(" ") as [string, string];
			const res = await t.api(method, path.replaceAll(":x", "nothing"), method === "GET" || method === "DELETE" ? undefined : {});
			expect(`${operation}: ${res.body.error?.message ?? ""}`).not.toContain("No route");
			expect(res.status).toBeLessThan(500);
		}
	});
});

