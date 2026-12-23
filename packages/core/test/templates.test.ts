import { describe, expect, it } from "vitest";
import { definePlugin } from "../src/plugins/define.js";
import { TEMPLATES } from "../src/schema/defaults.js";
import { createCustomer, createWorkspace } from "./helpers.js";

const plugin = (id: string) => definePlugin({ id, version: "1.0.0" });

describe("workspace templates", () => {
	it("start a workspace with only what its template brings", async () => {
		const t = await createWorkspace({ template: "essentials" });
		const app = await t.api("GET", "/app");
		expect(app.body.data.collections.map((c: { slug: string }) => c.slug)).toEqual(["customers", "contacts", "notes"]);
		const bad = await createWorkspace({ template: "billing" }).then(() => null);
		expect(bad).toBeNull();
	});

	it("let the workspace remove every seeded field but the customer's name", async () => {
		const t = await createWorkspace({ template: "essentials" });
		expect((await t.api("DELETE", "/schema/collections/customers/fields/kind")).status).toBe(200);
		expect((await t.api("DELETE", "/schema/collections/customers/fields/lifecycle")).status).toBe(200);
		expect((await t.api("DELETE", "/schema/collections/customers/fields/name")).status).toBe(403);
		expect((await t.api("DELETE", "/schema/collections/notes")).status).toBe(200);
		expect((await createCustomer(t, { name: "Ana" })).data).toEqual({ name: "Ana", email: null, phone: null, tax_id: null, billing_email: null, address: null, postal_code: null, city: null, country: null });
	});

	it("installs the plugins the template names, and offers the rest", async () => {
		const telecom = { ...TEMPLATES[1]!, id: "telecom", label: "Telecom", plugins: ["lines"] };
		const t = await createWorkspace({ template: "telecom", templates: [...TEMPLATES, telecom], catalog: [plugin("lines"), plugin("portability")] });
		const offered = (await t.api("GET", "/plugins")).body.data;
		expect(offered.installed.map((p: { id: string }) => p.id)).toEqual(["lines"]);
		expect(offered.available.map((p: { id: string }) => p.id)).toEqual(["portability"]);
	});

	it("rejects a template the deployment does not have", async () => {
		await expect(createWorkspace({ template: "bakery" })).rejects.toThrow(/Unknown template; use one of essentials, billing/);
	});
});

describe("money", () => {
	it("is a number in the workspace's currency, and plain numbers can become money", async () => {
		const t = await createWorkspace();
		const schema = async () => (await t.api("GET", "/schema")).body.data.collections.find((c: { slug: string }) => c.slug === "invoices");
		const invoices = await schema();
		expect(invoices.fields.find((f: { slug: string }) => f.slug === "total").type).toBe("money");
		expect(invoices.fields.some((f: { slug: string }) => f.slug === "currency")).toBe(false);
		await t.api("POST", "/schema/collections/invoices/fields", { slug: "discount", label: "Discount", type: "number" });
		const v = t.rt.schema.version();
		const retyped = await t.api("PATCH", "/schema/collections/invoices/fields/discount", { type: "money" });
		expect(retyped.body.data.type).toBe("money");
		expect(t.rt.schema.version()).toBeGreaterThan(v);
		expect((await schema()).fields.find((f: { slug: string }) => f.slug === "discount").type).toBe("money");
		expect((await t.api("PATCH", "/schema/collections/invoices/fields/discount", { type: "text" })).status).toBe(409);
	});
});
