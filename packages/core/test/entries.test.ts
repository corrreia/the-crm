import { describe, expect, it } from "vitest";
import { WorkspaceRuntime } from "../src/workspace/runtime.js";
import { ORIGIN, createChild, createCustomer, createWorkspace, type TestWorkspace } from "./helpers.js";

describe("schema", () => {
	it("starts with the base collections", async () => {
		const t = await createWorkspace();
		const { collections } = (await t.api("GET", "/schema")).body.data;
		expect(collections.map((c: { slug: string }) => c.slug)).toEqual(["customers", "contacts", "contracts", "subscriptions", "invoices", "notes", "plans"]);
		const customers = collections[0];
		expect(customers).toMatchObject({ scope: "customer", titleField: "name", system: true });
		expect(customers.fields.find((f: { slug: string }) => f.slug === "kind")).toMatchObject({ type: "select", options: ["person", "company"], required: true });
		expect(customers.fields.find((f: { slug: string }) => f.slug === "email")).toMatchObject({ type: "email", indexed: true });
		const subscriptions = collections.find((c: { slug: string }) => c.slug === "subscriptions");
		expect(subscriptions.fields.find((f: { slug: string }) => f.slug === "plan")).toMatchObject({ type: "reference", target: "plans" });
		// No CMS leftovers on collections or fields.
		for (const key of ["supports", "dateField", "hidden", "hasSeo", "routable"]) expect(customers).not.toHaveProperty(key);
		expect(customers.fields[0]).not.toHaveProperty("validation");
	});

	it("adds custom fields that every customer's database picks up on its next call", async () => {
		const t = await createWorkspace();
		const ana = await createCustomer(t, { name: "Ana" });
		const before = t.customers.runtime(ana.id);

		const field = await t.api("POST", "/schema/collections/customers/fields", {
			slug: "segment",
			label: "Segment",
			type: "select",
			indexed: true,
			options: ["smb", "enterprise"],
		});
		expect(field.status).toBe(201);
		expect(field.body.data).toMatchObject({ slug: "segment", options: ["smb", "enterprise"], system: false });
		const updated = await t.api("PATCH", `/entries/customers/${ana.id}`, { data: { segment: "enterprise" } });
		expect(updated.status).toBe(200);
		expect(updated.body.data.data.segment).toBe("enterprise");
		expect(t.customers.runtime(ana.id)).toBe(before);

		const list = await t.api("GET", `/entries/customers?filter=${encodeURIComponent(JSON.stringify({ segment: "enterprise" }))}`);
		expect(list.body.data.items.map((i: { id: string }) => i.id)).toEqual([ana.id]);

		const bad = await t.api("PATCH", `/entries/customers/${ana.id}`, { data: { segment: "galactic" } });
		expect(bad.status).toBe(400);
		expect(bad.body.error).toMatchObject({ code: "VALIDATION_ERROR", details: { issues: [{ path: "segment" }] } });

		expect((await t.api("PATCH", "/schema/collections/customers/fields/segment", { type: "text" })).status).toBe(409);
		expect((await t.api("PATCH", "/schema/collections/customers/fields/segment", { options: ["smb", "mid", "enterprise"] })).body.data.options).toHaveLength(3);
		expect((await t.api("DELETE", "/schema/collections/customers/fields/segment")).status).toBe(200);
		const after = await t.api("GET", `/entries/customers/${ana.id}`);
		expect(after.body.data.data).not.toHaveProperty("segment");
		expect((await t.api("DELETE", "/schema/collections/customers/fields/name")).status).toBe(403);
	});

	it("creates collections that belong to customers by default", async () => {
		const t = await createWorkspace();
		const created = await t.api("POST", "/schema/collections", { slug: "tickets", label: "Tickets", labelSingular: "Ticket" });
		expect(created.body.data).toMatchObject({ slug: "tickets", scope: "child", fields: [] });
		await t.api("POST", "/schema/collections/tickets/fields", { slug: "title", label: "Title", type: "text", required: true, searchable: true });
		expect((await t.api("PATCH", "/schema/collections/tickets", { titleField: "title", listColumns: ["title"] })).body.data).toMatchObject({ titleField: "title" });

		const ana = await createCustomer(t, { name: "Ana" });
		const ticket = await createChild(t, "tickets", ana.id, { title: "Printer on fire" });
		expect(ticket).toMatchObject({ title: "Printer on fire", customerId: ana.id });
		const customer = await t.api("GET", `/entries/customers/${ana.id}?include=related`);
		expect(customer.body.data.related.tickets).toEqual({ total: 1, items: [expect.objectContaining({ id: ticket.id, title: "Printer on fire" })] });
		expect((await t.api("POST", "/schema/collections", { slug: "users", label: "Users" })).status).toBe(400);
		expect((await t.api("POST", "/schema/collections/tickets/fields", { slug: "photo", label: "Photo", type: "image" })).status).toBe(400);
		expect((await t.api("POST", "/schema/collections/tickets/fields", { slug: "kind", label: "Kind", type: "select" })).status).toBe(400);

		expect((await t.api("DELETE", "/schema/collections/tickets")).status).toBe(409);
		expect((await t.api("DELETE", "/schema/collections/tickets?force=1")).status).toBe(200);
		expect((await t.api("GET", `/entries/customers/${ana.id}?include=related`)).body.data.related).not.toHaveProperty("tickets");
	});
});

describe("page layout", () => {
	it("keeps how pages read apart from the schema, so customers' databases never migrate for it", async () => {
		const t = await createWorkspace();
		const version = t.rt.schema.snapshot().version;
		const saved = await t.api("PATCH", "/schema/collections/invoices", {
			layout: { highlights: ["total", "state"], panels: [{ key: "some-plugin/panel", place: "hidden" }], timelineField: "due_at" },
		});
		expect(saved.body.data.layout).toEqual({ highlights: ["total", "state"], panels: [{ key: "some-plugin/panel", place: "hidden" }], timelineField: "due_at" });
		expect(t.rt.schema.snapshot().version).toBe(version);

		expect((await t.api("PATCH", "/schema/collections/invoices", { layout: { timelineField: "number" } })).status).toBe(400);
		expect((await t.api("PATCH", "/schema/collections/invoices", { layout: { highlights: ["a", "b", "c", "d", "e", "f", "g"] } })).status).toBe(400);
		// Unset, the timeline uses the first indexed date field; null keeps the collection off it.
		await t.api("PATCH", "/schema/collections/invoices", { layout: { timelineField: null } });
		expect((await t.api("GET", "/schema")).body.data.collections.find((c: { slug: string }) => c.slug === "invoices").layout.timelineField).toBeNull();
		await t.api("PATCH", "/schema/collections/invoices", { layout: {} });
		expect((await t.api("GET", "/schema")).body.data.collections.find((c: { slug: string }) => c.slug === "invoices").layout.timelineField).toBe("issued_at");
	});
});

describe("timelines", () => {
	const field = (t: TestWorkspace, collection: string, body: Record<string, unknown>) => t.api("POST", `/schema/collections/${collection}/fields`, body);
	const global = async (t: TestWorkspace, collection: string, data: Record<string, unknown>) => (await t.api("POST", `/entries/${collection}`, { data })).body.data;
	const titles = (items: Array<{ entry: { title: string } }>) => items.map((i) => i.entry.title);

	/** A workshop: repairs are done on a vehicle, and the vehicle is a customer's. */
	async function workshop() {
		const t = await createWorkspace();
		await t.api("POST", "/schema/collections", { slug: "vehicles", label: "Vehicles", labelSingular: "Vehicle", scope: "global" });
		await field(t, "vehicles", { slug: "plate", label: "Plate", type: "text" });
		await field(t, "vehicles", { slug: "owner", label: "Owner", type: "reference", target: "customers" });
		await t.api("PATCH", "/schema/collections/vehicles", { titleField: "plate" });
		await t.api("POST", "/schema/collections", { slug: "repairs", label: "Repairs", labelSingular: "Repair", scope: "global" });
		await field(t, "repairs", { slug: "what", label: "What", type: "text" });
		await field(t, "repairs", { slug: "vehicle", label: "Vehicle", type: "reference", target: "vehicles" });
		await field(t, "repairs", { slug: "booked", label: "Booked", type: "date" });
		await field(t, "repairs", { slug: "done", label: "Done", type: "date" });
		await t.api("PATCH", "/schema/collections/repairs", { titleField: "what" });
		const [ana, rui] = [await createCustomer(t, { name: "Ana" }), await createCustomer(t, { name: "Rui" })];
		const [van, car, other] = [await global(t, "vehicles", { plate: "VAN", owner: ana.id }), await global(t, "vehicles", { plate: "CAR", owner: ana.id }), await global(t, "vehicles", { plate: "RUI", owner: rui.id })];
		await global(t, "repairs", { what: "Brakes", vehicle: van.id, booked: "2026-01-01", done: "2026-03-05" });
		await global(t, "repairs", { what: "Belt", vehicle: van.id, booked: "2027-01-18" });
		await global(t, "repairs", { what: "Clutch", vehicle: car.id, done: "2026-02-01" });
		await global(t, "repairs", { what: "Paint", vehicle: car.id });
		await global(t, "repairs", { what: "Not Ana's", vehicle: other.id, done: "2026-02-02" });
		return { t, ana, rui, van, car };
	}
	const repairs = (path: string[]) => ({ collection: "repairs", path, date: "done", fallback: "booked" });

	it("follows links to any page, by way of an entry in between, with a second date and what has none", async () => {
		const { t, ana, rui, van, car } = await workshop();
		const invoice = { collection: "invoices", path: ["customerId"], date: "issued_at", fallback: null };
		await createChild(t, "invoices", ana.id, { number: "FT 1", issued_at: "2026-02-15" });
		const version = t.rt.schema.version();
		expect((await t.api("PATCH", "/schema/collections/customers", { layout: { timeline: [repairs(["vehicle", "owner"]), invoice] } })).body.data.layout.timeline).toEqual([repairs(["vehicle", "owner"]), invoice]);
		expect(t.rt.schema.version()).toBe(version);

		const { data } = (await t.api("GET", `/entries/customers/${ana.id}/timeline`)).body;
		expect(data.items.map((i: any) => [i.entry.title, i.at, i.field])).toEqual([
			["Belt", "2027-01-18", "booked"],
			["Brakes", "2026-03-05", "done"],
			["FT 1", "2026-02-15", "issued_at"],
			["Clutch", "2026-02-01", "done"],
		]);
		expect(data).toMatchObject({ more: false, undated: { total: 1, items: [{ title: "Paint" }] } });
		const short = (await t.api("GET", `/entries/customers/${ana.id}/timeline?limit=2`)).body.data;
		expect([titles(short.items), short.more]).toEqual([["Belt", "Brakes"], true]);

		expect((await t.api("GET", `/entries/vehicles/${van.id}/timeline`)).status).toBe(404);
		await t.api("PATCH", "/schema/collections/vehicles", { layout: { timeline: [repairs(["vehicle"])] } });
		expect(titles((await t.api("GET", `/entries/vehicles/${van.id}/timeline`)).body.data.items)).toEqual(["Belt", "Brakes"]);
		expect((await t.api("GET", "/openapi.json")).body).toHaveProperty(["paths", "/entries/vehicles/{id}/timeline"]);

		// Links are followed as they are now, and not through the trash.
		await t.api("PATCH", `/entries/vehicles/${van.id}`, { data: { owner: rui.id } });
		await t.api("DELETE", `/entries/vehicles/${car.id}`);
		const after = (await t.api("GET", `/entries/customers/${ana.id}/timeline`)).body.data;
		expect([titles(after.items), after.undated.total]).toEqual([["FT 1"], 0]);
		expect(titles((await t.api("GET", `/entries/customers/${rui.id}/timeline`)).body.data.items)).toEqual(["Belt", "Brakes", "Not Ana's"]);
	});

	it("shows customers everything dated they own until one is chosen, and again after null", async () => {
		const { t, ana } = await workshop();
		await createChild(t, "invoices", ana.id, { number: "FT 1", issued_at: "2026-02-15" });
		await createChild(t, "invoices", ana.id, { number: "FT 2" });
		const read = async () => (await t.api("GET", `/entries/customers/${ana.id}/timeline`)).body.data;
		const byDefault = await read();
		expect([titles(byDefault.items), byDefault.undated]).toEqual([["FT 1"], { items: [], total: 0 }]);
		await t.api("PATCH", "/schema/collections/customers", { layout: { timeline: [] } });
		expect((await read()).items).toEqual([]);
		// An app that sends a layout without the timeline leaves it.
		expect((await t.api("PATCH", "/schema/collections/customers", { layout: { highlights: ["email"] } })).body.data.layout).toMatchObject({ highlights: ["email"], timeline: [] });
		expect((await t.api("PATCH", "/schema/collections/customers", { layout: { timeline: null } })).body.data.layout).not.toHaveProperty("timeline");
		expect(titles((await read()).items)).toEqual(["FT 1"]);
	});

	it("refuses paths that lead elsewhere, and drops what is deleted later", async () => {
		const { t, ana } = await workshop();
		const save = (timeline: unknown) => t.api("PATCH", "/schema/collections/customers", { layout: { timeline } });
		for (const bad of [
			[repairs(["vehicle"])],
			[repairs([])],
			[repairs(["customerId"])],
			[repairs(["vehicle", "owner", "owner"])],
			[{ ...repairs(["vehicle", "owner"]), date: "what" }],
			[{ ...repairs(["vehicle", "owner"]), fallback: "nope" }],
			[{ ...repairs(["vehicle", "owner"]), collection: "nope" }],
			[repairs(["vehicle", "owner"]), repairs(["vehicle", "owner"])],
			"repairs",
		])
			expect((await save(bad)).status, JSON.stringify(bad)).toBe(400);

		await save([repairs(["vehicle", "owner"])]);
		await t.api("DELETE", "/schema/collections/repairs/fields/done");
		const { data } = (await t.api("GET", `/entries/customers/${ana.id}/timeline`)).body;
		expect([titles(data.items), data.undated.total]).toEqual([["Belt", "Brakes"], 2]);
		await t.api("DELETE", "/schema/collections/repairs/fields/vehicle");
		expect((await t.api("GET", `/entries/customers/${ana.id}/timeline`)).body.data.items).toEqual([]);
	});

	it("indexes the references it follows, also in tables made before they were", async () => {
		const { t, ana } = await workshop();
		t.rt.db.run(`DROP INDEX "co_repairs__vehicle"`);
		await t.api("PATCH", "/schema/collections/customers", { layout: { timeline: [repairs(["vehicle", "owner"])] } });
		const plan = t.rt.db.all(`EXPLAIN QUERY PLAN SELECT * FROM co_repairs WHERE vehicle IN (SELECT id FROM co_vehicles WHERE owner = ?)`, [ana.id]).map((r) => String(r.detail)).join("\n");
		expect(plan).toContain("co_repairs__vehicle");
		expect(plan).toContain("co_vehicles__owner");
	});
});

describe("migrations", () => {
	it("brings the directory's tables up to date when a migration changes the schema", async () => {
		const t = await createWorkspace();
		t.rt.db.run(`ALTER TABLE co_plans DROP COLUMN created_by`);
		t.rt.db.run(`UPDATE _crm_meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'schema_version'`);
		const restarted = new WorkspaceRuntime({ db: t.rt.db, customers: t.customers.client });
		expect(restarted.db.all(`PRAGMA table_info(co_plans)`).map((c) => c.name)).toContain("created_by");
	});
});

describe("entries", () => {
	it("keeps each customer, and what belongs to it, in the customer's own database", async () => {
		const t = await createWorkspace();
		const ana = await createCustomer(t, { name: "Ana Silva", email: "Ana@Example.com" });
		const globex = await createCustomer(t, { name: "Globex", kind: "company", tax_id: "PT500100200" });
		expect(ana).toMatchObject({
			collection: "customers",
			customerId: ana.id,
			title: "Ana Silva",
			version: 1,
			deletedAt: null,
			data: { kind: "person", lifecycle: "active", email: "ana@example.com" },
		});
		expect(Object.keys(ana).sort()).toEqual(["collection", "createdAt", "createdBy", "customerId", "data", "deletedAt", "id", "title", "updatedAt", "version"]);

		const contract = await createChild(t, "contracts", globex.id, { number: "C-001", start_date: "2026-01-01", end_date: "2026-12-31", value: 12000 });
		const sub = await createChild(t, "subscriptions", globex.id, { name: "Pro", billing_period: "yearly", amount: 1000, current_period_end: "2026-12-31" });
		await createChild(t, "invoices", ana.id, { number: "INV-1", total: 49.9 });

		expect(t.customers.ids().sort()).toEqual([ana.id, globex.id].sort());
		expect(t.customers.runtime(globex.id).customerId()).toBe(globex.id);
		expect(contract.customerId).toBe(globex.id);
		expect(contract.data).toMatchObject({ start_date: "2026-01-01", auto_renew: true, state: "active" });

		// Lists come from the directory, across customers or for one.
		const contracts = await t.api("GET", "/entries/contracts");
		expect(contracts.body.data).toMatchObject({ total: 1, items: [{ id: contract.id, title: "C-001", data: { number: "C-001" } }] });
		expect((await t.api("GET", `/entries/invoices?customer=${ana.id}`)).body.data.total).toBe(1);

		// One customer, with the first page of everything it owns.
		const full = await t.api("GET", `/entries/customers/${globex.id}?include=related`);
		expect(full.body.data.related.contracts.items.map((c: { id: string }) => c.id)).toEqual([contract.id]);
		expect(full.body.data.related.subscriptions).toMatchObject({ total: 1, items: [{ id: sub.id, title: "Pro" }] });
		expect(full.body.data.related.invoices).toEqual({ total: 0, items: [] });
		const back = await t.api("GET", `/entries/contracts/${contract.id}?include=related`);
		expect(back.body.data.related.customers.items).toEqual([expect.objectContaining({ id: globex.id, title: "Globex" })]);
		// Without include, no related.
		expect((await t.api("GET", `/entries/contracts/${contract.id}`)).body.data).not.toHaveProperty("related");
	});

	it("creates a customer's tables only when something is written to them", async () => {
		const t = await createWorkspace();
		const ana = await createCustomer(t, { name: "Ana" });
		const tables = () =>
			t.customers
				.runtime(ana.id)
				["db"].all(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'co_%'`)
				.map((r) => String(r.name));
		expect(tables()).toEqual(["co_customers"]);
		await createChild(t, "notes", ana.id, { subject: "Hi" });
		expect(tables().sort()).toEqual(["co_customers", "co_notes"]);
		const indexes = t.customers.runtime(ana.id)["db"].all(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name LIKE 'co_%'`);
		expect(indexes).toEqual([]);
	});

	it("validates against the schema", async () => {
		const t = await createWorkspace();
		const missing = await t.api("POST", "/entries/customers", { data: { email: "x@y.z" } });
		expect(missing.status).toBe(400);
		expect(missing.body.error.details.issues).toEqual([{ path: "name", message: "Required" }]);
		const wrong = await t.api("POST", "/entries/customers", { data: { name: "X", kind: "alien", email: "not-an-email", nope: 1 } });
		expect(wrong.body.error.details.issues.map((i: { path: string }) => i.path).sort()).toEqual(["email", "kind", "nope"]);
		const orphan = await t.api("POST", "/entries/contracts", { data: { number: "C-9" } });
		expect(orphan.body.error.details.issues[0].path).toBe("customerId");
		const ghost = await t.api("POST", "/entries/contracts", { data: { number: "C-9" }, customerId: "01NOPE" });
		expect(ghost.status).toBe(400);
		const ana = await createCustomer(t, { name: "Ana" });
		const date = await t.api("POST", "/entries/contracts", { data: { number: "C-9", start_date: "2026-02-30" }, customerId: ana.id });
		expect(date.body.error.details.issues[0].path).toBe("start_date");

		await t.api("POST", "/entries/plans", { data: { name: "Pro", code: "pro", amount: 10 } });
		const dup = await t.api("POST", "/entries/plans", { data: { name: "Pro 2", code: "pro" } });
		expect(dup.body.error.details.issues).toEqual([{ path: "code", message: "Another entry already has this value" }]);
	});

	it("saves straight away, and refuses a save based on an old version", async () => {
		const t = await createWorkspace();
		const ana = await createCustomer(t, { name: "Ana" });
		const saved = await t.api("PATCH", `/entries/customers/${ana.id}`, { data: { phone: "+351 912 345 678" }, version: 1 });
		expect(saved.body.data).toMatchObject({ version: 2, data: { phone: "+351 912 345 678" } });
		// No publishing step: lists and search have the change at once.
		expect((await t.api("GET", `/entries/customers?q=912`)).body.data.total).toBe(1);
		expect((await t.api("GET", `/entries/customers/${ana.id}`)).body.data.data.phone).toBe("+351 912 345 678");
		const stale = await t.api("PATCH", `/entries/customers/${ana.id}`, { data: { phone: "2" }, version: 1 });
		expect(stale.status).toBe(409);
		expect(stale.body.error.code).toBe("CONFLICT");
	});

	it("pages, sorts and searches lists from the directory", async () => {
		const t = await createWorkspace();
		for (const name of ["Zoe Ávila", "Bruno Costa", "Carla Dias"]) await createCustomer(t, { name });
		const first = await t.api("GET", "/entries/customers?limit=2&sort=name&order=asc");
		expect(first.body.data).toMatchObject({ total: 3, items: [{ title: "Bruno Costa" }, { title: "Carla Dias" }] });
		const next = await t.api("GET", `/entries/customers?limit=2&sort=name&order=asc&cursor=${first.body.data.nextCursor}`);
		expect(next.body.data.items.map((i: { title: string }) => i.title)).toEqual(["Zoe Ávila"]);
		expect(next.body.data.nextCursor).toBeUndefined();
		expect((await t.api("GET", "/entries/customers?sort=nope")).status).toBe(400);
		const found = await t.api("GET", "/entries/customers?q=avil");
		expect(found.body.data.items.map((i: { title: string }) => i.title)).toEqual(["Zoe Ávila"]);
		// Saving again replaces the entry's search row instead of adding one.
		const carla = (await t.api("GET", "/entries/customers?q=carla")).body.data.items[0];
		await t.api("PATCH", `/entries/customers/${carla.id}`, { data: { name: "Carla Dias Lopes" } });
		expect(t.rt.db.all(`SELECT * FROM _crm_search WHERE id = ?`, [carla.id])).toHaveLength(1);
		expect((await t.api("GET", "/entries/customers?q=carla")).body.data.items[0].title).toBe("Carla Dias Lopes");
		const search = await t.api("GET", '/search?q=carla"');
		expect(search.body.data.items).toEqual([expect.objectContaining({ collection: "customers", title: "Carla Dias Lopes", snippet: expect.any(String) })]);
	});

	it("moves an entry to another customer when its customer changes", async () => {
		const t = await createWorkspace();
		const a = await createCustomer(t, { name: "A" });
		const b = await createCustomer(t, { name: "B" });
		const note = await createChild(t, "notes", a.id, { subject: "Call" });
		const moved = await t.api("PATCH", `/entries/notes/${note.id}`, { customerId: b.id });
		expect(moved.body.data.customerId).toBe(b.id);
		expect((await t.api("GET", `/entries/notes?customer=${a.id}`)).body.data.total).toBe(0);
		expect((await t.api("GET", `/entries/notes?customer=${b.id}`)).body.data.items[0].id).toBe(note.id);

		// A delete the old customer resends late must not remove the moved copy.
		t.rt.applyIndexOps(t.customers.runtime(a.id).pendingOps().ops);
		expect((await t.api("GET", `/entries/notes/${note.id}`)).body.data.customerId).toBe(b.id);
		expect((await t.api("PATCH", `/entries/customers/${a.id}`, { customerId: b.id })).status).toBe(400);
	});

	it("heals the directory from the changes a customer's database keeps until confirmed", async () => {
		const t = await createWorkspace();
		const ana = await createCustomer(t, { name: "Ana" });
		await createChild(t, "invoices", ana.id, { number: "INV-7", total: 10 });
		// Lose the directory's copy, as if it crashed between the two writes.
		t.rt.db.run(`DELETE FROM ix_invoices`);
		expect((await t.api("GET", "/entries/invoices")).body.data.total).toBe(0);
		const pending = t.customers.runtime(ana.id).pendingOps();
		expect(pending.ops.length).toBeGreaterThan(0);
		t.rt.applyIndexOps(pending.ops);
		t.customers.runtime(ana.id).confirmOps(pending.seq);
		expect((await t.api("GET", "/entries/invoices")).body.data.items[0].data.number).toBe("INV-7");
		expect(t.customers.runtime(ana.id).hasPendingOps()).toBe(false);
		// And a full rebuild from the database's own tables.
		t.rt.db.run(`DELETE FROM ix_customers`);
		expect((await t.api("POST", `/customers/${ana.id}/reindex`)).body.data).toEqual({ entries: 2 });
		expect((await t.api("GET", "/entries/customers")).body.data.total).toBe(1);
	});

	it("trashes, restores and deletes for good", async () => {
		const t = await createWorkspace();
		const ana = await createCustomer(t, { name: "Ana" });
		await createChild(t, "contracts", ana.id, { number: "C-1" });
		expect((await t.api("DELETE", `/entries/customers/${ana.id}`)).body.data).toEqual({ deleted: true });
		expect((await t.api("GET", "/entries/customers")).body.data.total).toBe(0);
		expect((await t.api("GET", "/entries/customers?trash=1")).body.data.items[0]).toMatchObject({ id: ana.id, deletedAt: expect.any(String) });
		expect((await t.api("POST", `/entries/customers/${ana.id}/restore`)).body.data.deletedAt).toBeNull();
		expect((await t.api("GET", "/entries/customers")).body.data.total).toBe(1);

		expect((await t.api("DELETE", `/entries/customers/${ana.id}?permanent=1`)).status).toBe(200);
		expect((await t.api("GET", "/entries/customers")).body.data.total).toBe(0);
		expect((await t.api("GET", "/entries/contracts")).body.data.total).toBe(0);
		expect(t.rt.db.all(`SELECT * FROM _crm_search`)).toHaveLength(0);
		expect(t.rt.db.all(`SELECT * FROM _crm_search_rows`)).toHaveLength(0);
		expect(t.customers.runtime(ana.id).exec({ customerId: ana.id, schemaVersion: t.rt.schema.version(), op: { op: "reindex" } })).toMatchObject({ result: 0 });
	});

	it("keeps global collections in the directory and checks references to them", async () => {
		const t = await createWorkspace();
		const plan = (await t.api("POST", "/entries/plans", { data: { name: "Pro", code: "pro", amount: 29, billing_period: "monthly" } })).body.data;
		expect(plan.customerId).toBeNull();
		const ana = await createCustomer(t, { name: "Ana" });
		const sub = await createChild(t, "subscriptions", ana.id, { name: "Pro for Ana", plan: plan.id, amount: 29 });
		expect(sub.data.plan).toBe(plan.id);
		const bad = await t.api("POST", "/entries/subscriptions", { data: { name: "X", plan: "nope" }, customerId: ana.id });
		expect(bad.body.error.details.issues[0].path).toBe("plan");
		expect((await t.api("DELETE", "/schema/collections/plans?force=1")).status).toBe(409);
	});

	it("imports customers with everything they own, validated, in one call each", async () => {
		const t = await createWorkspace();
		const plan = (await t.api("POST", "/entries/plans", { data: { name: "Pro", code: "pro", amount: 29 } })).body.data;
		const res = await t.api("POST", "/import", {
			customers: [
				{
					data: { name: "Globex", kind: "company" },
					related: {
						contacts: [{ data: { name: "Hank", email: "hank@globex.com" } }],
						subscriptions: [{ data: { name: "Pro", plan: plan.id, amount: 29, current_period_end: "2027-01-31" } }],
						invoices: [{ data: { number: "INV-1", total: 29, state: "paid" } }, { data: { number: "INV-2", total: 29 } }],
					},
				},
				{ data: { name: "Ana" } },
			],
		});
		expect(res.status).toBe(201);
		expect(res.body.data).toMatchObject({ customers: 2, entries: 6 });
		const [globex] = res.body.data.ids;
		expect(t.customers.ids()).toHaveLength(2);
		const full = (await t.api("GET", `/entries/customers/${globex}?include=related`)).body.data;
		expect(full.related.invoices.total).toBe(2);
		expect((await t.api("GET", "/entries/invoices?filter=" + encodeURIComponent('{"state":"issued"}'))).body.data.items[0].title).toBe("INV-2");
		expect((await t.api("GET", "/search?q=hank")).body.data.items[0]).toMatchObject({ collection: "contacts", customerId: globex });

		// One bad entry rejects the whole batch before anything is written, and says where.
		const bad = await t.api("POST", "/import", {
			customers: [{ data: { name: "Ok" } }, { data: { name: "Bad" }, related: { invoices: [{ data: { number: "X", state: "nope" } }] } }],
		});
		expect(bad.status).toBe(400);
		expect(bad.body.error.details.issues[0].path).toBe("customers.1.related.invoices.0.data.state");
		expect(t.customers.ids()).toHaveLength(2);
		expect((await t.api("POST", "/import", { customers: [{ data: { name: "X" }, related: { plans: [] } }] })).status).toBe(400);
	});

	it("gives the app what it needs in one call, and a dashboard", async () => {
		const t = await createWorkspace();
		const ana = await createCustomer(t, { name: "Ana" });
		await createChild(t, "notes", ana.id, { subject: "Hello" });
		const app = (await t.api("GET", "/app")).body.data;
		expect(app).toMatchObject({
			workspace: { name: "Acme" },
			user: { email: "owner@acme.test", role: "admin" },
			settings: { name: "Acme", currency: "EUR", timezone: "UTC" },
			plugins: { pages: [], widgets: [] },
		});
		expect(app.collections).toHaveLength(7);
		const dashboard = (await t.api("GET", "/dashboard")).body.data;
		expect(dashboard.counts).toMatchObject({ customers: 1, notes: 1, invoices: 0 });
		expect(dashboard.recent.map((r: { title: string }) => r.title).sort()).toEqual(["Ana", "Hello"]);
		expect((await t.api("PATCH", "/settings", { currency: "usd" })).status).toBe(400);
		expect((await t.api("PATCH", "/settings", { name: "Acme Lda", currency: "USD" })).body.data).toMatchObject({ name: "Acme Lda", currency: "USD" });
	});
});

describe("auth", () => {
	it("takes a session's writes only from the app", async () => {
		const t = await createWorkspace();
		const headers = { ...t.session(), "content-type": "application/json" };
		const write = (extra: object) => t.raw("POST", "/api/entries/customers", { headers: { ...headers, ...extra }, body: JSON.stringify({ data: { name: "Via the app" } }) });
		expect((await write({})).status).toBe(403);
		expect((await write({ "x-crm-request": "1" })).status).toBe(201);
		expect((await t.raw("GET", "/api/app")).status).toBe(401);
	});

	it("limits tokens to their scopes and people to their role", async () => {
		const t = await createWorkspace();
		const readOnly = (await t.api("POST", "/tokens", { name: "BI", scopes: ["read"] })).body.data;
		expect(readOnly.token).toMatch(/^crm_/);
		expect(readOnly.info).toMatchObject({ name: "BI", scopes: ["read"], prefix: readOnly.token.slice(0, 11) });
		expect((await t.api("GET", "/entries/customers", undefined, readOnly.token)).status).toBe(200);
		expect((await t.api("POST", "/entries/customers", { data: { name: "X" } }, readOnly.token)).status).toBe(403);
		expect((await t.api("GET", "/schema", undefined, "crm_nope")).status).toBe(401);
		expect((await t.api("POST", "/tokens", { name: "Bad", scopes: ["content:read"] })).status).toBe(400);

		const invite = await t.api("POST", "/invites", { email: "carl@acme.test", role: "viewer" });
		expect(invite.body.data).toMatchObject({ email: "carl@acme.test", role: "viewer" });
		expect(invite.body.data.url.startsWith(`${ORIGIN}/login?invite=`)).toBe(true);
		const secret = new URL(invite.body.data.url).searchParams.get("invite")!;
		expect((await t.api("GET", `/invites/${secret}`, undefined, null)).body.data).toEqual({ email: "carl@acme.test", role: "viewer" });
		await t.rt.people.redeem(secret, "Carl");
		const carlsSession = t.session("carl@acme.test");
		const asCarl = (method: string, path: string, body?: unknown) =>
			t.raw(method, `/api${path}`, { headers: { ...carlsSession, "content-type": "application/json", "x-crm-request": "1" }, body: body ? JSON.stringify(body) : undefined });
		expect((await asCarl("GET", "/entries/customers")).status).toBe(200);
		expect((await asCarl("POST", "/entries/customers", { data: { name: "Carl's" } })).status).toBe(403);
		expect((await asCarl("GET", "/users")).status).toBe(403);
		expect((await t.api("GET", `/invites/${secret}`, undefined, null)).status).toBe(400);

		const users = (await t.api("GET", "/users")).body.data.items;
		const carl = users.find((u: { email: string }) => u.email === "carl@acme.test");
		expect((await t.api("PATCH", `/users/${carl.id}`, { role: "member" })).body.data.role).toBe("member");
		expect((await asCarl("POST", "/entries/customers", { data: { name: "Carl's" } })).status).toBe(201);
		const customer = (await (await asCarl("GET", "/entries/customers?q=carl")).json()).data.items[0];
		// Members trash; only managers and admins delete for good.
		expect((await asCarl("DELETE", `/entries/customers/${customer.id}?permanent=1`)).status).toBe(403);
		expect((await asCarl("DELETE", `/entries/customers/${customer.id}`)).status).toBe(200);
		expect((await t.api("PATCH", `/users/${carl.id}`, { disabled: true })).body.data.disabled).toBe(true);
		expect((await asCarl("GET", "/entries/customers")).status).toBe(401);

		const owner = users.find((u: { email: string }) => u.email === "owner@acme.test");
		expect((await t.api("PATCH", `/users/${owner.id}`, { role: "manager" })).body.error?.code).toBe("SELF_ROLE_CHANGE");
	});
});
