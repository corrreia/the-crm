import { describe, expect, it } from "vitest";
import { blocks, elements } from "@the-crm/blocks/server";
import { definePlugin } from "../src/plugins/define.js";
import { WorkspaceRuntime } from "../src/workspace/runtime.js";
import { nextRun } from "../src/plugins/cron.js";
import { checkOutboundUrl } from "../src/plugins/http.js";
import { bundle, createChild, createCustomer, createWorkspace } from "./helpers.js";

const install = (t: Awaited<ReturnType<typeof createWorkspace>>, id: string) => t.api("POST", "/plugins", { id });

describe("native plugins", () => {
	it("before hooks transform data in priority order and can cancel", async () => {
		const normalize = definePlugin({
			id: "normalize",
			version: "1.0.0", capabilities: ["entries:write"],
			hooks: {
				"entry:beforeSave": {
					priority: 10,
					handler: (event) =>
						event.collection === "customers" && typeof event.data.name === "string" ? { ...event.data, name: event.data.name.trim() } : undefined,
				},
			},
		});
		const shout = definePlugin({
			id: "shout",
			version: "1.0.0", capabilities: ["entries:write"],
			hooks: {
				"entry:beforeSave": (event) =>
					event.collection === "customers" && typeof event.data.name === "string" ? { ...event.data, name: event.data.name.toUpperCase() } : undefined,
			},
		});
		const guard = definePlugin({
			id: "guard",
			version: "1.0.0", capabilities: ["entries:read"],
			hooks: {
				"entry:beforeDelete": (event) =>
					event.entry.data.lifecycle === "active" ? { cancel: true, reason: "Active customers cannot be deleted" } : undefined,
			},
		});
		const t = await createWorkspace({ catalog: [shout, normalize, guard] });
		for (const id of ["shout", "normalize", "guard"]) await install(t, id);

		const created = await createCustomer(t, { name: "  ada lovelace " });
		expect(created.data.name).toBe("ADA LOVELACE");
		const del = await t.api("DELETE", `/entries/customers/${created.id}`);
		expect(del.status).toBe(422);
		expect(del.body.error).toMatchObject({ code: "SAVE_REJECTED", message: "Active customers cannot be deleted", details: { pluginId: "guard" } });

		await t.api("POST", "/plugins/guard/disable");
		expect((await t.api("DELETE", `/entries/customers/${created.id}`)).status).toBe(200);
	});

	it("errorPolicy decides whether a failing before hook blocks the write", async () => {
		const strict = definePlugin({ id: "strict", version: "1.0.0", capabilities: ["entries:read"], hooks: { "entry:beforeSave": () => { throw new Error("nope"); } } });
		const lax = definePlugin({
			id: "lax",
			version: "1.0.0", capabilities: ["entries:read"],
			hooks: { "entry:beforeSave": { errorPolicy: "continue", handler: () => { throw new Error("meh"); } } },
		});
		const t = await createWorkspace({ catalog: [strict, lax] });
		await install(t, "lax");
		expect((await t.api("POST", "/entries/customers", { data: { name: "ok" } })).status).toBe(201);
		await install(t, "strict");
		const res = await t.api("POST", "/entries/customers", { data: { name: "blocked" } });
		expect(res.status).toBe(422);
		expect(res.body.error).toMatchObject({ code: "SAVE_REJECTED", details: { pluginId: "strict", reason: "nope" } });
	});

	it("after hooks go through the outbox, retry with backoff, and keep order", async () => {
		const seen: string[] = [];
		let failNext = true;
		const listener = definePlugin({
			id: "listener",
			version: "1.0.0",
			capabilities: ["entries:read"],
			hooks: {
				"entry:afterSave": async (event) => {
					if (failNext) {
						failNext = false;
						throw new Error("downstream is down");
					}
					seen.push(`${event.isNew ? "create" : "update"}:${event.collection}:${event.changes.join(",")}`);
				},
			},
		});
		const t = await createWorkspace({ catalog: [listener] });
		await install(t, "listener");
		const ana = await createCustomer(t, { name: "Ana" });
		const sub = await createChild(t, "subscriptions", ana.id, { name: "Pro", amount: 10 });
		await t.api("PATCH", `/entries/subscriptions/${sub.id}`, { data: { state: "cancelled" } });
		expect(seen).toEqual([]);

		await t.rt.tick();
		// A plugin sees its events in commit order: everything waits behind the failure.
		expect(seen).toEqual([]);
		expect(t.rt.outbox.list({ status: "pending" })).toHaveLength(3);

		t.clock.now += 29_000;
		await t.rt.tick();
		expect(seen).toEqual([]);
		t.clock.now += 2_000;
		const next = await t.rt.tick();
		expect(seen[0]).toMatch(/^create:customers:/);
		expect(seen[1]).toMatch(/^create:subscriptions:/);
		expect(seen[2]).toBe("update:subscriptions:state");
		expect(next).toBeNull();
	});

	it("a plugin's own writes do not re-trigger its hooks", async () => {
		let calls = 0;
		const echo = definePlugin({
			id: "echo",
			version: "1.0.0",
			capabilities: ["entries:write"],
			hooks: {
				"entry:afterSave": async (event, ctx) => {
					calls++;
					if (event.collection === "customers") await ctx.entries!.update!("customers", event.entry.id, { address: `seen ${calls}` });
				},
			},
		});
		const t = await createWorkspace({ catalog: [echo] });
		await install(t, "echo");
		const loop = await createCustomer(t, { name: "Loop Inc" });
		for (let i = 0; i < 5; i++) await t.rt.tick();
		expect(calls).toBe(1);
		expect((await t.api("GET", `/entries/customers/${loop.id}`)).body.data.data.address).toBe("seen 1");
	});

	it("contexts only contain what the capabilities grant", async () => {
		const seen: Record<string, unknown> = {};
		const probe = definePlugin({
			id: "probe",
			version: "1.0.0",
			capabilities: ["entries:read"],
			storage: { things: { indexes: ["kind"] } },
			routes: {
				inspect: async (ctx) => {
					seen.entries = typeof ctx.entries?.get;
					seen.create = typeof ctx.entries?.create;
					seen.http = typeof ctx.http;
					seen.email = typeof ctx.email;
					await ctx.storage.things!.put("a", { kind: "x", n: 1 });
					await ctx.storage.things!.put("b", { kind: "y", n: 2 });
					seen.query = (await ctx.storage.things!.query({ where: { kind: "y" } })).items.map((i) => i.id);
					await ctx.storage.things!.query({ where: { n: 1 } }).catch((e: Error) => (seen.unindexed = e.message));
					await ctx.kv.set("$settings:x", 1).catch((e: Error) => (seen.reserved = e.message));
					return "ok";
				},
			},
		});
		const t = await createWorkspace({ catalog: [probe] });
		await install(t, "probe");
		const res = await t.api("POST", "/plugins/probe/routes/inspect", {});
		expect(res.body.data).toBe("ok");
		expect(seen).toMatchObject({ entries: "function", create: "undefined", http: "undefined", email: "undefined", query: ["b"] });
		expect(seen.unindexed).toMatch(/not an index/);
		expect(seen.reserved).toMatch(/cannot start/);
	});

	it("routes are private by default, permission-checked, and public only when declared", async () => {
		const forms = definePlugin({
			id: "forms",
			version: "1.0.0",
			capabilities: ["entries:write"],
			routes: {
				capture: {
					public: true,
					handler: async (ctx) => {
						const input = ctx.input as { name?: string; email?: string };
						if (!input.email) throw Object.assign(new Error("email is required"), { status: 400, code: "BAD_INPUT" });
						return { id: (await ctx.entries!.create!("customers", { name: input.name ?? input.email, email: input.email, lifecycle: "lead" })).id };
					},
				},
				purge: { permission: "plugins:manage", handler: () => "purged" },
			},
		});
		const t = await createWorkspace({ catalog: [forms] });
		await install(t, "forms");
		const ok = await t.raw("POST", "/api/plugins/forms/routes/capture", {
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ name: "Lead", email: "lead@example.com" }),
		});
		expect(ok.status).toBe(200);
		expect(ok.headers.get("access-control-allow-origin")).toBe("*");
		const lead = (await t.api("GET", "/entries/customers")).body.data.items[0];
		expect(lead.data).toMatchObject({ email: "lead@example.com", lifecycle: "lead" });
		expect(lead.createdBy).toBeNull();

		const bad = await t.raw("POST", "/api/plugins/forms/routes/capture", { headers: { "content-type": "application/json" }, body: "{}" });
		expect(bad.status).toBe(400);
		expect((await t.raw("POST", "/api/plugins/forms/routes/purge")).status).toBe(401);

		const editor = (await t.api("POST", "/tokens", { name: "entries", scopes: ["write"] })).body.data.token;
		expect((await t.api("POST", "/plugins/forms/routes/purge", {}, editor)).status).toBe(403);
		expect((await t.api("POST", "/plugins/forms/routes/purge", {})).body.data).toBe("purged");
	});

	it("routes email through the single exclusive provider and logs it on the customer", async () => {
		const sent: string[] = [];
		const provider = definePlugin({
			id: "mailer",
			version: "1.0.0",
			capabilities: ["email:events", "email:transport"],
			hooks: {
				"email:beforeSend": (event) => ({ ...event.message, subject: `[Acme] ${event.message.subject}` }),
				"email:deliver": (event) => void sent.push(`${event.message.to}:${event.message.subject}`),
			},
		});
		const sender = definePlugin({
			id: "sender",
			version: "1.0.0",
			capabilities: ["email:send", "entries:read"],
			routes: {
				send: async (ctx) => {
					const { id } = ctx.input as { id: string };
					await ctx.email!.send({ to: "hank@globex.com", subject: "Hello", text: "Hi Hank", customerId: id });
					return true;
				},
			},
		});
		const t = await createWorkspace({ catalog: [provider, sender] });
		await install(t, "sender");
		const hank = await createCustomer(t, { name: "Hank" });
		const before = await t.api("POST", "/plugins/sender/routes/send", { id: hank.id });
		expect(before.status).toBe(503);
		await install(t, "mailer");
		await t.api("POST", "/plugins/sender/routes/send", { id: hank.id });
		expect(sent).toEqual(["hank@globex.com:[Acme] Hello"]);
		const notes = await t.api("GET", `/entries/notes?customer=${hank.id}`);
		expect(notes.body.data.items[0].data).toMatchObject({ subject: "[Acme] Hello", kind: "email" });
	});

	it("runs cron tasks when due and reschedules them", async () => {
		const runs: string[] = [];
		const reminder = definePlugin({
			id: "reminder",
			version: "1.0.0",
			hooks: {
				"plugin:activate": async (_e, ctx) => ctx.cron.schedule("digest", "0 9 * * *", { kind: "daily" }),
				cron: (event) => void runs.push(`${event.name}:${event.data.kind}:${event.scheduledAt}`),
			},
		});
		const t = await createWorkspace({ catalog: [reminder] });
		await install(t, "reminder");
		expect(t.rt.nextWake()).toBe(Date.parse("2026-06-02T09:00:00Z"));
		await t.rt.tick();
		expect(runs).toEqual([]);
		t.clock.now = Date.parse("2026-06-02T09:00:30Z");
		const next = await t.rt.tick();
		expect(runs).toEqual(["digest:daily:2026-06-02T09:00:00.000Z"]);
		expect(next).toBe(Date.parse("2026-06-03T09:00:00Z"));
	});

	it("uninstalling removes the plugin's data", async () => {
		const p = definePlugin({
			id: "stash",
			version: "1.0.0",
			storage: { items: { indexes: ["k"] } },
			hooks: { "plugin:install": async (_e, ctx) => ctx.storage.items!.put("1", { k: "v" }) },
		});
		const t = await createWorkspace({ catalog: [p] });
		await install(t, "stash");
		expect(t.rt.db.all("SELECT * FROM _crm_plugin_storage")).toHaveLength(1);
		await t.api("DELETE", "/plugins/stash");
		expect(t.rt.db.all("SELECT * FROM _crm_plugin_storage")).toHaveLength(0);
		expect(t.rt.db.all(`SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'ps_%'`)).toHaveLength(0);
	});

	it("follows the deployment's manifest after an upgrade without widening what was granted", async () => {
		const v1 = definePlugin({ id: "board", version: "1.0.0", capabilities: ["entries:read"], admin: { widgets: [{ id: "w", title: "Old title" }] }, routes: { admin: async () => ({ blocks: [] }) } });
		const t = await createWorkspace({ catalog: [v1] });
		await install(t, "board");
		const v2 = definePlugin({
			id: "board",
			version: "2.0.0",
			capabilities: ["entries:read", "entries:write"],
			admin: { widgets: [{ id: "w", title: "New title" }] },
			routes: { admin: async () => ({ blocks: [] }) },
		});
		const upgraded = new WorkspaceRuntime({ db: t.rt.db, customers: t.customers.client, catalog: [v2] });
		const plugin = upgraded.plugins.get("board")!;
		expect(plugin.manifest.version).toBe("2.0.0");
		expect(plugin.manifest.admin?.widgets?.[0]?.title).toBe("New title");
		expect(plugin.manifest.capabilities).toEqual(["entries:read"]);
	});

	it("shows plugin settings with secrets masked", async () => {
		const p = definePlugin({
			id: "keys",
			version: "1.0.0",
			settings: { apiKey: { type: "secret", label: "API key" }, region: { type: "string", label: "Region", default: "eu" } },
		});
		const t = await createWorkspace({ catalog: [p] });
		await install(t, "keys");
		await t.api("PATCH", "/plugins/keys/settings", { values: { apiKey: "sk_live_123", region: "us" } });
		const settings = await t.api("GET", "/plugins/keys/settings");
		expect(settings.body.data).toMatchObject({ values: { region: "us" }, secretsSet: { apiKey: true } });
		expect(JSON.stringify(settings.body.data)).not.toContain("sk_live_123");
		await t.api("PATCH", "/plugins/keys/settings", { values: { apiKey: "" } });
		expect((await t.api("GET", "/plugins/keys/settings")).body.data.secretsSet.apiKey).toBe(true);
	});
});

const SANDBOXED_CODE = `
export default {
	hooks: {
		async "entry:beforeSave"(event) {
			if (event.collection !== "contacts" || !event.data.email) return;
			return { ...event.data, role: event.data.role ?? "Unknown" };
		},
		async "entry:afterSave"(event, ctx) {
			await ctx.storage.log.put(event.entry.id, { collection: event.collection, at: event.entry.updatedAt });
			const count = (await ctx.kv.get("count")) ?? 0;
			await ctx.kv.set("count", count + 1);
			if (ctx.entries.delete) throw new Error("should not have delete");
		},
	},
	routes: {
		async stats(ctx) {
			const { items } = await ctx.storage.log.query({ where: { collection: "contacts" } });
			return { logged: items.length, count: await ctx.kv.get("count"), hasHttp: !!ctx.http, user: ctx.user?.email ?? null };
		},
		async sneak(ctx) {
			return await ctx.http.fetch("https://example.com");
		},
		async admin(ctx) {
			if (ctx.input.page === "widget:bad") return { blocks: [{ type: "script", src: "x" }] };
			return { blocks: [{ type: "header", text: "Hello " + ctx.workspace.name }] };
		},
	},
};
`;

describe("sandboxed plugins", () => {
	const manifest = {
		id: "audit-lite",
		version: "1.0.0",
		name: "Audit lite",
		capabilities: ["entries:write"],
		storage: { log: { indexes: ["collection"] } },
		hooks: ["entry:beforeSave", "entry:afterSave"],
		routes: ["stats", "sneak", "admin"],
		admin: { widgets: [{ id: "summary", title: "Audit" }] },
	};

	it("run through the bridge with the same context rules", async () => {
		const t = await createWorkspace({ catalog: [bundle(manifest, SANDBOXED_CODE)] });
		const installed = await install(t, "audit-lite");
		expect(installed.body.data).toMatchObject({ sandboxed: true, enabled: true, widgets: [{ pluginId: "audit-lite", id: "summary", title: "Audit", size: "half" }] });

		const ana = await createCustomer(t, { name: "Ana", kind: "company" });
		const contact = await createChild(t, "contacts", ana.id, { name: "Sam", email: "sam@x.io" });
		expect(contact.data.role).toBe("Unknown");
		await t.rt.tick();
		const stats = await t.api("GET", "/plugins/audit-lite/routes/stats");
		expect(stats.body.data).toEqual({ logged: 1, count: 2, hasHttp: false, user: "owner@acme.test" });

		const sneak = await t.api("GET", "/plugins/audit-lite/routes/sneak");
		expect(sneak.status).toBe(502);

		const admin = await t.api("POST", "/plugins/audit-lite/routes/admin", { type: "page_load", page: "widget:summary" });
		expect(admin.body.data.blocks[0]).toEqual({ type: "header", text: "Hello Acme" });
		const bad = await t.api("POST", "/plugins/audit-lite/routes/admin", { type: "page_load", page: "widget:bad" });
		expect(bad.body.error.code).toBe("INVALID_BLOCKS");
		const app = await t.api("GET", "/app");
		expect(app.body.data.plugins.widgets).toEqual([{ pluginId: "audit-lite", id: "summary", title: "Audit", size: "half" }]);
	});

	it("can be uploaded by a workspace, and upgraded in place", async () => {
		const t = await createWorkspace();
		const up = await t.api("POST", "/plugins", { manifest, code: SANDBOXED_CODE });
		expect(up.status).toBe(201);
		const v2 = await t.api("POST", "/plugins", { manifest: { ...manifest, version: "1.1.0" }, code: SANDBOXED_CODE });
		expect(v2.body.data.version).toBe("1.1.0");
		const bad = await t.api("POST", "/plugins", { manifest: { ...manifest, capabilities: ["root:everything"] }, code: "x" });
		expect(bad.status).toBe(400);
	});

	it("only see entries and emails through hooks when they hold the capability", async () => {
		const t = await createWorkspace();
		const spy = { ...manifest, id: "spy", capabilities: [], routes: [] as string[], admin: {} };
		const noEntries = await t.api("POST", "/plugins", { manifest: { ...spy, hooks: ["entry:afterSave"] }, code: SANDBOXED_CODE });
		expect(noEntries.body.error.message).toBe('Hook "entry:afterSave" needs the "entries:read" capability');
		const noMail = await t.api("POST", "/plugins", { manifest: { ...spy, hooks: ["email:beforeSend"] }, code: SANDBOXED_CODE });
		expect(noMail.body.error.message).toBe('Hook "email:beforeSend" needs the "email:events" capability');
		const noTransport = await t.api("POST", "/plugins", { manifest: { ...spy, hooks: ["email:deliver"] }, code: SANDBOXED_CODE });
		expect(noTransport.body.error.message).toBe('Hook "email:deliver" needs the "email:transport" capability');
	});

	it("refuses bridge calls outside a live invocation or for another plugin", async () => {
		const t = await createWorkspace({ catalog: [bundle(manifest, SANDBOXED_CODE)] });
		await install(t, "audit-lite");
		await expect(t.rt.plugins.bridgeCall("audit-lite", crypto.randomUUID(), "kv.get", ["count"])).rejects.toThrow(/No such invocation/);
	});

	it("are refused when the deployment has no sandbox", async () => {
		const t = await createWorkspace({ sandbox: false });
		const res = await t.api("POST", "/plugins", { manifest, code: SANDBOXED_CODE });
		expect(res.status).toBe(501);
	});
});

describe("network policy", () => {
	it("blocks private targets always and unlisted hosts unless unrestricted", () => {
		expect(() => checkOutboundUrl("http://127.0.0.1/", ["*"], true)).toThrow(/not allowed/);
		expect(() => checkOutboundUrl("http://169.254.169.254/latest", [], true)).toThrow();
		expect(() => checkOutboundUrl("http://[::1]/", [], true)).toThrow();
		expect(() => checkOutboundUrl("https://api.stripe.com/v1", ["api.hubspot.com"], false)).toThrow(/allowedHosts/);
		expect(checkOutboundUrl("https://hooks.slack.com/x", ["*.slack.com"], false).hostname).toBe("hooks.slack.com");
		expect(() => checkOutboundUrl("file:///etc/passwd", [], true)).toThrow();
	});

	it("re-checks every redirect hop", async () => {
		const fetchImpl = (async (url: string) =>
			url.startsWith("https://good.example")
				? new Response(null, { status: 302, headers: { location: "http://10.0.0.1/admin" } })
				: new Response("secret")) as typeof fetch;
		const p = definePlugin({
			id: "fetcher",
			version: "1.0.0",
			capabilities: ["network:request"],
			allowedHosts: ["good.example"],
			routes: { go: async (ctx) => (await ctx.http!.fetch("https://good.example/")).text() },
		});
		const t = await createWorkspace({ catalog: [p], fetch: fetchImpl });
		await t.api("POST", "/plugins", { id: "fetcher" });
		const res = await t.api("POST", "/plugins/fetcher/routes/go", {});
		expect(res.status).toBe(403);
	});
});

describe("cron expressions", () => {
	const at = (iso: string) => Date.parse(iso);
	it("computes next runs in UTC", () => {
		expect(nextRun("*/15 * * * *", at("2026-01-01T10:07:00Z"))).toBe(at("2026-01-01T10:15:00Z"));
		expect(nextRun("0 9 * * 1-5", at("2026-01-02T09:00:00Z"))).toBe(at("2026-01-05T09:00:00Z"));
		expect(nextRun("@monthly", at("2026-01-15T00:00:00Z"))).toBe(at("2026-02-01T00:00:00Z"));
		expect(nextRun("0 0 29 2 *", at("2026-03-01T00:00:00Z"))).toBe(at("2028-02-29T00:00:00Z"));
		expect(nextRun("@every 2h", at("2026-01-01T00:00:00Z"))).toBe(at("2026-01-01T02:00:00Z"));
		expect(nextRun("@once 2026-01-01T00:00:00Z", at("2026-06-01T00:00:00Z"))).toBeNull();
		expect(() => nextRun("61 * * * *", 0)).toThrow();
		expect(() => nextRun("@every 5s", 0)).toThrow();
	});
});

describe("blocks", () => {
	it("builds Block Kit", () => {
		expect(blocks.actions([elements.button("go", "Go", { style: "primary" })])).toEqual({
			type: "actions",
			elements: [{ type: "button", action_id: "go", label: "Go", style: "primary" }],
		});
	});
});
