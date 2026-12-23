import { describe, expect, it } from "vitest";
import { createSettings } from "../src/plugins/storage.js";
import { SecretBox } from "../src/plugins/secrets.js";
import { createWorkspace, type TestWorkspace } from "./helpers.js";

const KEY_A = `crm_enc_v1_${"A".repeat(43)}`;
const KEY_B = `crm_enc_v1_${"B".repeat(42)}A`;
const manifest = {
	id: "mailer",
	version: "1.0.0",
	routes: ["show"],
	settings: { api_key: { type: "secret", label: "API key" }, from: { type: "string", label: "From" } },
};
const code = `export default { routes: { show: async (ctx) => ({ key: await ctx.settings.get("api_key"), all: await ctx.settings.all() }) } };`;

async function withPlugin(encryptionKey?: string): Promise<TestWorkspace> {
	const t = await createWorkspace({ encryptionKey });
	expect((await t.api("POST", "/plugins", { manifest, code })).status).toBe(201);
	return t;
}
const stored = (t: TestWorkspace) => String(t.rt.db.all(`SELECT value FROM _crm_plugin_kv WHERE key = '$settings:api_key'`)[0]?.value);
const save = (t: TestWorkspace, values: Record<string, unknown>) => t.api("PATCH", "/plugins/mailer/settings", { values });
const settings = (t: TestWorkspace, keys: string) => createSettings(t.rt.db, t.rt.plugins.require("mailer").manifest, new SecretBox(keys));

describe("plugin secrets", () => {
	it("are encrypted in the database, open to the plugin, and never shown by the API", async () => {
		const t = await withPlugin();
		const saved = await save(t, { api_key: "sk_live_123", from: "a@b.pt" });
		expect(saved.body.data).toMatchObject({ values: { from: "a@b.pt" }, secretsSet: { api_key: true } });
		expect(JSON.stringify(saved.body)).not.toContain("sk_live_123");
		expect(stored(t)).not.toContain("sk_live_123");
		const shown = await t.api("POST", "/plugins/mailer/routes/show", {});
		expect(shown.body.data).toEqual({ key: "sk_live_123", all: { api_key: "sk_live_123", from: "a@b.pt" } });
	});

	it("saved before there was a key are encrypted when next read", async () => {
		const t = await withPlugin();
		t.rt.db.run(`INSERT INTO _crm_plugin_kv (plugin_id, key, value) VALUES ('mailer', '$settings:api_key', '"old_plain"')`);
		expect(await settings(t, KEY_A).get("api_key")).toBe("old_plain");
		expect(stored(t)).not.toContain("old_plain");
		expect(await settings(t, KEY_A).get("api_key")).toBe("old_plain");
	});

	it("move to a new key, and open nowhere else", async () => {
		const t = await withPlugin(KEY_A);
		await save(t, { api_key: "s3cret" });
		// Copied to another plugin, it is of no use to it.
		const sealed = JSON.parse(stored(t));
		await expect(new SecretBox(KEY_A).open("mailer", "api_key", sealed)).resolves.toBe("s3cret");
		await expect(new SecretBox(KEY_A).open("other", "api_key", sealed)).rejects.toMatchObject({ code: "SECRET_UNREADABLE" });
		await expect(settings(t, KEY_B).get("api_key")).rejects.toMatchObject({ code: "SECRET_UNREADABLE" });
		expect(await settings(t, `${KEY_B}, ${KEY_A}`).get("api_key")).toBe("s3cret");
		expect(await settings(t, KEY_B).get("api_key")).toBe("s3cret");
		// The settings page still opens with a secret it can't read, so it can be entered again.
		expect((await settings(t, KEY_A).overview()).secretsSet).toEqual({ api_key: true });
	});

	it("are not saved in the clear when the deployment has no key, or a bad one", async () => {
		const none = await withPlugin("");
		expect((await save(none, { api_key: "x" })).body.error.code).toBe("ENCRYPTION_KEY_MISSING");
		expect((await save(none, { from: "a@b.pt" })).status).toBe(200);
		const bad = await withPlugin("hunter2");
		expect((await save(bad, { api_key: "x" })).body.error.code).toBe("ENCRYPTION_KEY_INVALID");
		expect(stored(bad)).toBe("undefined");
	});
});
