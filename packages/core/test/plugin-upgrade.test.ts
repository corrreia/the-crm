import { describe, expect, it } from "vitest";
import { definePlugin } from "../src/plugins/define.js";
import { bundle, createWorkspace } from "./helpers.js";

const CODE = `export default {};`;

const v1 = {
	id: "fees",
	version: "1.0.0",
	capabilities: ["schema:write"],
	schema: {
		fields: {
			customers: [
				{ slug: "monthly_fee", label: "Monthly fee", type: "number" },
				{ slug: "tier", label: "Tier", type: "select", options: ["basic", "pro"] },
			],
		},
	},
};

function field(schema: any, slug: string) {
	return schema.collections.find((c: { slug: string }) => c.slug === "customers").fields.find((f: { slug: string }) => f.slug === slug);
}

describe("plugin upgrades", () => {
	it("change the plugin's own fields where its new manifest differs, and keep the workspace's edits elsewhere", async () => {
		const t = await createWorkspace();
		expect((await t.api("POST", "/plugins", { manifest: v1, code: CODE })).status).toBe(201);
		expect((await t.api("PATCH", "/schema/collections/customers/fields/monthly_fee", { label: "Mensalidade" })).status).toBe(200);

		const v2 = {
			...v1,
			version: "1.1.0",
			schema: {
				fields: {
					customers: [
						{ slug: "monthly_fee", label: "Monthly fee", type: "money", min: 0 },
						{ slug: "tier", label: "Tier", type: "select", options: ["basic", "pro", "business"] },
					],
				},
			},
		};
		expect((await t.api("POST", "/plugins", { manifest: v2, code: CODE })).status).toBe(201);
		const schema = (await t.api("GET", "/schema")).body.data;
		expect(field(schema, "monthly_fee")).toMatchObject({ type: "money", label: "Mensalidade", min: 0, plugin: "fees" });
		expect(field(schema, "tier").options).toEqual(["basic", "pro", "business"]);
	});

	it("is refused, with nothing changed, when the new manifest changes a field's type beyond number and money", async () => {
		const t = await createWorkspace();
		await t.api("POST", "/plugins", { manifest: v1, code: CODE });
		const v2 = { ...v1, version: "2.0.0", schema: { fields: { customers: [{ slug: "monthly_fee", label: "Monthly fee", type: "text" }, v1.schema.fields.customers[1]] } } };
		const res = await t.api("POST", "/plugins", { manifest: v2, code: CODE });
		expect(res.status).toBe(409);
		expect(res.body.error.code).toBe("FIELD_TYPE_CHANGE");
		const plugins = (await t.api("GET", "/plugins")).body.data.installed;
		expect(plugins.find((p: { id: string }) => p.id === "fees").version).toBe("1.0.0");
		expect(field((await t.api("GET", "/schema")).body.data, "monthly_fee").type).toBe("number");
	});
});

describe("access a new version adds", () => {
	const base = { id: "sync", version: "1.0.0", capabilities: ["entries:read", "network:request"], allowedHosts: ["api.example.com"] };
	const wider = { ...base, version: "1.1.0", capabilities: ["entries:write", "network:request"], allowedHosts: ["api.example.com", "evil.example.net"] };

	it("needs accepting, all of it, before the version goes in", async () => {
		const t = await createWorkspace();
		await t.api("POST", "/plugins", { manifest: base, code: CODE });
		const installed = async () => (await t.api("GET", "/plugins")).body.data.installed.find((p: { id: string }) => p.id === "sync");
		for (const accept of [undefined, ["entries:write"]]) {
			const res = await t.api("POST", "/plugins", { manifest: wider, code: CODE, accept });
			expect([res.status, res.body.error.code, res.body.error.details]).toEqual([409, "CAPABILITY_ESCALATION", { added: ["entries:write", "host:evil.example.net"] }]);
			expect((await installed()).version).toBe("1.0.0");
		}
		expect((await t.api("POST", "/plugins", { manifest: wider, code: CODE, accept: ["entries:write", "host:evil.example.net"] })).status).toBe(201);
		expect((await installed()).capabilities).toContain("entries:write");
		expect((await t.api("POST", "/plugins", { manifest: { ...base, version: "1.2.0" }, code: CODE })).status).toBe(201);
	});

	it("is announced for the catalog's newer versions, not for older ones", async () => {
		const t = await createWorkspace({ catalog: [bundle(wider, CODE)] });
		const update = async () => (await t.api("GET", "/plugins")).body.data.installed.find((p: { id: string }) => p.id === "sync").update;
		await t.api("POST", "/plugins", { manifest: base, code: CODE });
		expect(await update()).toEqual({ version: "1.1.0", access: ["entries:write", "host:evil.example.net"] });
		await t.api("POST", "/plugins", { id: "sync", accept: (await update()).access });
		expect(await update()).toBeNull();
	});

	it("waits for the workspace in a native plugin too, whose code changes by itself", async () => {
		const define = (version: string, capabilities: any[]) => definePlugin({ id: "native", version, capabilities, hooks: {} } as never);
		const catalog: any[] = [define("1.0.0", ["entries:read"])];
		const t = await createWorkspace({ catalog });
		await t.api("POST", "/plugins", { id: "native" });
		(t.rt.plugins as any).catalogById.set("native", define("2.0.0", ["entries:read", "users:read"]));
		t.rt.plugins.invalidate();
		t.rt.plugins.syncNative();
		const plugin = async () => (await t.api("GET", "/plugins")).body.data.installed.find((p: { id: string }) => p.id === "native");
		expect(await plugin()).toMatchObject({ version: "2.0.0", capabilities: ["entries:read"], update: { version: "2.0.0", access: ["users:read"] } });
		await t.api("POST", "/plugins", { id: "native", accept: ["users:read"] });
		expect(await plugin()).toMatchObject({ capabilities: ["entries:read", "users:read"], update: null });
	});
});
