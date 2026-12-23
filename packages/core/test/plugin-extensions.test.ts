import { describe, expect, it } from "vitest";
import { definePlugin } from "../src/plugins/define.js";
import { validateManifest } from "../src/plugins/define.js";
import { bundle, createCustomer, createWorkspace } from "./helpers.js";

type Workspace = Awaited<ReturnType<typeof createWorkspace>>;
const admin = (t: Workspace, pluginId: string, body: unknown, token?: string) => t.api("POST", `/plugins/${pluginId}/routes/admin`, body, token);

const balance = definePlugin({
	id: "balance",
	version: "1.0.0",
	capabilities: ["entries:write"],
	admin: {
		panels: [{ id: "summary", title: "Balance", collections: ["customers"] }],
		actions: [{ id: "flag", label: "Flag", collections: ["customers"], confirm: "Flag this customer?" }],
	},
	routes: {
		async admin(ctx) {
			const input = ctx.input as Record<string, unknown>;
			if (ctx.ui?.surface === "entry-action") {
				await ctx.entries!.update!("customers", ctx.ui.entry.id, { lifecycle: "churned" });
				return { toast: { message: `Flagged ${ctx.ui.entry.title}`, type: "success" }, refresh: true };
			}
			if (ctx.ui?.surface === "entry-panel") {
				return { blocks: [{ type: "header", text: `${ctx.ui.extensionId}: ${ctx.ui.entry.title} (${input.type})` }] };
			}
			return { blocks: [{ type: "header", text: "page" }] };
		},
	},
});

describe("entry panels and actions", () => {
	it("gives the plugin the entry the host loaded, never the one the app claims", async () => {
		const t = await createWorkspace({ catalog: [balance] });
		await t.api("POST", "/plugins", { id: "balance" });
		const carla = await createCustomer(t, { name: "Carla Dias" });

		const app = (await t.api("GET", "/app")).body.data;
		expect(app.plugins.panels).toEqual([{ pluginId: "balance", id: "summary", title: "Balance", collections: ["customers"], home: null }]);
		expect(app.plugins.actions[0]).toMatchObject({ id: "flag", confirm: "Flag this customer?", danger: false });

		const panel = await admin(t, "balance", {
			type: "panel_load",
			panel: "summary",
			entry: { collection: "customers", id: carla.id },
			ui: { surface: "entry-panel", extensionId: "summary", entry: { id: carla.id, title: "Forged" } },
		});
		expect(panel.body.data.blocks[0].text).toBe("summary: Carla Dias (panel_load)");

		expect((await admin(t, "balance", { type: "panel_load", panel: "summary", entry: { collection: "invoices", id: carla.id } })).status).toBe(404);
		expect((await admin(t, "balance", { type: "panel_load", panel: "nope", entry: { collection: "customers", id: carla.id } })).status).toBe(404);
		expect((await admin(t, "balance", { type: "panel_load", panel: "summary", entry: { collection: "customers", id: "missing" } })).status).toBe(404);
		expect((await admin(t, "balance", { type: "panel_load", panel: "summary" })).status).toBe(400);
		// A page call is untouched, and cannot smuggle an entry in.
		expect((await admin(t, "balance", { type: "page_load", page: "/", ui: { surface: "entry-panel" } })).body.data.blocks[0].text).toBe("page");
	});

	it("runs actions for writers only, and lets them answer with just a toast", async () => {
		const t = await createWorkspace({ catalog: [balance] });
		await t.api("POST", "/plugins", { id: "balance" });
		const carla = await createCustomer(t, { name: "Carla Dias" });
		const reader = (await t.api("POST", "/tokens", { name: "BI", scopes: ["read"] })).body.data.token;
		const call = { type: "entry_action", action: "flag", entry: { collection: "customers", id: carla.id } };

		expect((await admin(t, "balance", call, reader)).status).toBe(403);
		const res = await admin(t, "balance", call);
		expect(res.body.data).toEqual({ blocks: [], toast: { message: "Flagged Carla Dias", type: "success" }, refresh: true });
		expect((await t.api("GET", `/entries/customers/${carla.id}`)).body.data.data.lifecycle).toBe("churned");
	});

	it("reaches sandboxed plugins through the bridge", async () => {
		const manifest = {
			id: "peek",
			version: "1.0.0",
			routes: ["admin"],
			admin: { panels: [{ id: "peek", title: "Peek", collections: ["customers"] }] },
		};
		const code = `export default { routes: { async admin(ctx) { return { blocks: [{ type: "header", text: ctx.ui.surface + " " + ctx.ui.entry.title }] }; } } };`;
		const t = await createWorkspace({ catalog: [bundle(manifest, code)] });
		await t.api("POST", "/plugins", { id: "peek" });
		const carla = await createCustomer(t, { name: "Carla Dias" });
		const res = await admin(t, "peek", { type: "panel_load", panel: "peek", entry: { collection: "customers", id: carla.id } });
		expect(res.body.data.blocks[0].text).toBe("entry-panel Carla Dias");
	});

	it("checks what manifests declare", () => {
		const base = { id: "x-plugin", version: "1.0.0", routes: ["admin"] };
		expect(() => validateManifest({ ...base, admin: { panels: [{ id: "p", title: "P" }] } })).toThrow(/collections/);
		expect(() => validateManifest({ ...base, admin: { actions: [{ id: "a", label: "A", collections: ["Bad Slug"] }] } })).toThrow(/collections/);
		expect(() => validateManifest({ id: "x-plugin", version: "1.0.0", admin: { panels: [{ id: "p", title: "P", collections: ["customers"] }] } })).toThrow(/admin" route/);
		const ok = validateManifest({ ...base, admin: { actions: [{ id: "a", label: "A", collections: ["customers"], confirm: " Sure? ", danger: true, extra: 1 }] } });
		expect(ok.admin.actions).toEqual([{ id: "a", label: "A", collections: ["customers"], confirm: "Sure?", danger: true }]);
	});
});

const tickets = (version = "1.0.0", extra: Record<string, unknown>[] = []) =>
	definePlugin({
		id: "tickets",
		version,
		capabilities: ["schema:write", "entries:write"],
		schema: {
			collections: [
				{
					slug: "tickets",
					label: "Tickets",
					labelSingular: "Ticket",
					scope: "child",
					titleField: "subject",
					fields: [
						{ slug: "subject", label: "Subject", type: "text", required: true, searchable: true },
						{ slug: "state", label: "State", type: "select", options: ["open", "closed"], indexed: true },
						...(extra as never[]),
					],
				},
			],
			fields: { customers: [{ slug: "open_tickets", label: "Open tickets", type: "integer", min: 0 }] },
		},
	});

describe("plugin schema", () => {
	it("creates its collections and fields on install, and keeps them while installed", async () => {
		const t = await createWorkspace({ catalog: [tickets()] });
		expect((await t.api("POST", "/plugins", { id: "tickets" })).status).toBe(201);
		const schema = (await t.api("GET", "/schema")).body.data.collections;
		const ticketsDef = schema.find((c: { slug: string }) => c.slug === "tickets");
		expect(ticketsDef).toMatchObject({ scope: "child", plugin: "tickets", titleField: "subject" });
		expect(ticketsDef.fields.map((f: { slug: string; plugin: string }) => [f.slug, f.plugin])).toEqual([
			["subject", "tickets"],
			["state", "tickets"],
		]);
		expect(schema.find((c: { slug: string }) => c.slug === "customers").fields.find((f: { slug: string }) => f.slug === "open_tickets").plugin).toBe("tickets");

		const carla = await createCustomer(t, { name: "Carla Dias", open_tickets: 1 });
		const ticket = await t.api("POST", "/entries/tickets", { customerId: carla.id, data: { subject: "Cannot sign in", state: "open" } });
		expect(ticket.status).toBe(201);
		expect((await t.api("GET", "/entries/tickets?filter=" + encodeURIComponent(JSON.stringify({ state: "open" })))).body.data.total).toBe(1);

		expect((await t.api("DELETE", "/schema/collections/tickets")).body.error.code).toBe("PLUGIN_OWNED");
		expect((await t.api("DELETE", "/schema/collections/customers/fields/open_tickets")).body.error.code).toBe("PLUGIN_OWNED");
		// Relabelling is still the workspace's call.
		expect((await t.api("PATCH", "/schema/collections/tickets", { label: "Support" })).status).toBe(200);

		// Uninstalling leaves the data, now the workspace's own.
		expect((await t.api("DELETE", "/plugins/tickets")).status).toBe(200);
		expect((await t.api("GET", `/entries/tickets/${ticket.body.data.id}`)).body.data.data.subject).toBe("Cannot sign in");
		expect((await t.api("DELETE", "/schema/collections/customers/fields/open_tickets")).status).toBe(200);

		// Installing again adopts what it finds only if it is still its own.
		const again = await t.api("POST", "/plugins", { id: "tickets" });
		expect(again.status).toBe(409);
		expect(again.body.error.code).toBe("SCHEMA_CONFLICT");
	});

	it("installs nothing when its schema clashes with the workspace's", async () => {
		const t = await createWorkspace({ catalog: [tickets()] });
		await t.api("POST", "/schema/collections/customers/fields", { slug: "open_tickets", label: "Mine", type: "text" });
		const res = await t.api("POST", "/plugins", { id: "tickets" });
		expect(res.body.error.code).toBe("SCHEMA_CONFLICT");
		expect((await t.api("GET", "/schema")).body.data.collections.some((c: { slug: string }) => c.slug === "tickets")).toBe(false);
		expect((await t.api("GET", "/plugins")).body.data.installed.some((p: { id: string }) => p.id === "tickets")).toBe(false);
	});

	it("needs schema:write, and adds a new version's fields on upgrade", async () => {
		expect(() =>
			validateManifest({ id: "x-plugin", version: "1.0.0", schema: { fields: { customers: [{ slug: "a", label: "A", type: "text" }] } } }),
		).toThrow(/schema:write/);

		const t = await createWorkspace({ catalog: [tickets()] });
		await t.api("POST", "/plugins", { id: "tickets" });
		const { WorkspaceRuntime } = await import("../src/workspace/runtime.js");
		const upgraded = new WorkspaceRuntime({
			db: t.rt.db,
			customers: t.customers.client,
			catalog: [tickets("1.1.0", [{ slug: "priority", label: "Priority", type: "select", options: ["low", "high"] }])],
		});
		expect(upgraded.schema.get("tickets")!.fields.map((f) => f.slug)).toEqual(["subject", "state", "priority"]);
		expect(upgraded.plugins.get("tickets")!.manifest.version).toBe("1.1.0");
	});
});
