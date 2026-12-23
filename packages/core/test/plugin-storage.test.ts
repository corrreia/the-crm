import { describe, expect, it } from "vitest";
import { createWorkspace } from "./helpers.js";

const code = `export default { routes: {
	put: async (ctx) => { await ctx.storage.refs.put(ctx.input.id, ctx.input.data); return { ok: true }; },
	find: async (ctx) => (await ctx.storage.refs.query(ctx.input)).items.map((i) => i.id),
} };`;
const manifest = (version: string, refs: unknown) => ({ id: "refs", version, routes: ["put", "find"], storage: { refs } });

async function setup(refs: unknown) {
	const t = await createWorkspace();
	const install = (version: string, next: unknown) => t.api("POST", "/plugins", { manifest: manifest(version, next), code });
	expect((await install("1.0.0", refs)).status).toBe(201);
	const put = async (id: string, data: unknown) => {
		const res = await t.api("POST", "/plugins/refs/routes/put", { id, data });
		return res.status === 200 ? "ok" : `${res.status} ${res.body.error.code}`;
	};
	const find = async (input: unknown) => (await t.api("POST", "/plugins/refs/routes/find", input as never)).body.data;
	const indexes = () => t.rt.db.all(`SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'ps_%'`).map((r) => String(r.name));
	return { t, install, put, find, indexes };
}

describe("plugin storage indexes", () => {
	it("keep the values of a unique index apart, one field or several", async () => {
		const { put, find } = await setup({ uniqueIndexes: ["number", ["entity", "ref"]] });
		expect(await put("a", { number: 1, entity: "x", ref: 1 })).toBe("ok");
		expect(await put("b", { number: 1, entity: "y", ref: 1 })).toBe("409 UNIQUE_CONFLICT");
		expect(await put("b", { number: 2, entity: "x", ref: 1 })).toBe("409 UNIQUE_CONFLICT");
		expect(await put("b", { number: 2, entity: "x", ref: 2 })).toBe("ok");
		expect(await put("a", { number: 1, entity: "x", ref: 1, seen: true })).toBe("ok");
		expect([await put("c", {}), await put("d", {})]).toEqual(["ok", "ok"]);
		expect(await find({ where: { entity: "x" }, orderBy: { field: "ref", direction: "desc" } })).toEqual(["b", "a"]);
	});

	it("are used by queries over several fields", async () => {
		const { t } = await setup({ indexes: [["entity", "at"]] });
		const plan = t.rt.db.all(
			`EXPLAIN QUERY PLAN SELECT id FROM _crm_plugin_storage WHERE plugin_id = 'refs' AND collection = 'refs' AND json_extract(data, '$.entity') = ? ORDER BY json_extract(data, '$.at')`,
			["x"],
		);
		expect(plan.map((r) => String(r.detail)).join()).toMatch(/^SEARCH _crm_plugin_storage USING INDEX ps_refs\/refs\/entity,at/);
	});

	it("follow the manifest on upgrade, and go with the plugin", async () => {
		const { t, install, put, indexes } = await setup({ indexes: ["number"] });
		await put("a", { number: 1 });
		await put("b", { number: 1 });
		const clash = await install("1.1.0", { uniqueIndexes: ["number"] });
		expect([clash.status, clash.body.error.code]).toEqual([409, "UNIQUE_CONFLICT"]);
		expect(indexes()).toHaveLength(1);
		await put("b", { number: 2 });
		expect((await install("1.1.0", { uniqueIndexes: ["number"] })).status).toBe(201);
		expect(indexes()).toEqual(["ps_refs/refs/unique:number"]);
		await t.api("DELETE", "/plugins/refs");
		expect(indexes()).toEqual([]);
	});

	it("are refused when they are not field names", async () => {
		const t = await createWorkspace();
		for (const index of ["a'b", [], ["a", "a"], ["a", "b.c"]]) expect((await t.api("POST", "/plugins", { manifest: manifest("1.0.0", { uniqueIndexes: [index] }), code })).status).toBe(400);
	});
});
