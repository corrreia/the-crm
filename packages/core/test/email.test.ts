import { describe, expect, it } from "vitest";
import type { EmailTransport } from "../src/email/mailer.js";
import type { CatalogEntry } from "../src/plugins/types.js";
import { definePlugin } from "../src/plugins/define.js";
import { bundle, createCustomer, createWorkspace, type TestWorkspace, ORIGIN } from "./helpers.js";

type Sent = Parameters<EmailTransport["send"]>[0];

const native = definePlugin({
	id: "dunning",
	version: "1.0.0",
	capabilities: ["email:send"],
	routes: {
		send: async (ctx) => ctx.email!.send({ to: "ana@example.com", subject: "Overdue", text: "Please pay", ...(ctx.input as object) }),
		senders: async (ctx) => ctx.email!.senders(),
	},
});
const sandboxed = bundle(
	{ id: "dunning", version: "1.0.0", capabilities: ["email:send"], routes: ["send", "senders"] },
	`export default { routes: {
		send: async (ctx) => ctx.email.send({ to: "ana@example.com", subject: "Overdue", text: "Please pay", ...ctx.input }),
		senders: async (ctx) => ctx.email.senders(),
	} };`,
);

async function setup(catalog: CatalogEntry[] = [native], from: string | null = "crm@crm.test") {
	const sent: Sent[] = [];
	const t = await createWorkspace({ catalog, email: { id: "cloudflare", label: "Cloudflare Email", from, send: async (m) => void sent.push(m) } });
	return { t, sent };
}
const addSender = async (t: TestWorkspace, email: string, name = "") => (await t.api("POST", "/email/senders", { email, name })).body.data;

describe("who email is from", () => {
	it("is the deployment's address until the workspace adds its own", async () => {
		const { t, sent } = await setup();
		await t.api("POST", "/invites", { email: "ana@acme.test", role: "member" });
		const billing = await addSender(t, "Billing@acme.test", "Acme Billing");
		expect(billing).toMatchObject({ email: "billing@acme.test", isDefault: true });
		await t.api("POST", "/invites", { email: "rui@acme.test", role: "member" });
		expect(sent.map((m) => m.from)).toEqual([
			{ email: "crm@crm.test", name: "Acme" },
			{ email: "billing@acme.test", name: "Acme Billing" },
		]);
	});

	it("can be any address, and says which domain to set up when Cloudflare refuses it", async () => {
		const { t } = await setup();
		const sender = await addSender(t, "billing@new-domain.test");
		t.rt.mailer["builtin"]!.send = async () => {
			throw Object.assign(new Error("domain not onboarded"), { code: "E_SENDER_NOT_VERIFIED" });
		};
		const res = await t.api("POST", "/email/test", { sender: sender.id });
		expect(res.body.error).toMatchObject({ code: "SENDER_NOT_READY", message: "Cloudflare Email can't send from billing@new-domain.test yet: set up the domain new-domain.test there first" });
	});

	it.each([
		["native", native],
		["sandboxed", sandboxed],
	])("is what an admin gave each plugin (%s)", async (_mode, plugin) => {
		const { t, sent } = await setup([plugin]);
		await t.api("POST", "/plugins", { id: "dunning" });
		const send = (input: object) => t.api("POST", "/plugins/dunning/routes/send", input);
		const main = await addSender(t, "hello@acme.test", "Acme");
		const billing = await addSender(t, "billing@acme.test", "Billing");
		const legal = await addSender(t, "legal@acme.test", "Legal");

		expect((await send({})).status).toBe(200);
		// Nobody gave it billing@ yet.
		expect((await send({ from: "billing@acme.test" })).body.error).toMatchObject({ code: "SENDER_NOT_ALLOWED" });
		await t.api("PATCH", "/email", { plugins: { dunning: [billing.id, legal.id] } });
		expect((await t.api("POST", "/plugins/dunning/routes/senders", {})).body.data).toEqual([
			{ email: "billing@acme.test", name: "Billing" },
			{ email: "legal@acme.test", name: "Legal" },
		]);
		expect((await send({})).status).toBe(200);
		expect((await send({ from: "Whatever <LEGAL@acme.test>" })).status).toBe(200);
		expect((await send({ from: main.email })).status).toBe(403);
		expect(sent.map((m) => m.from)).toEqual([
			{ email: "hello@acme.test", name: "Acme" },
			{ email: "billing@acme.test", name: "Billing" },
			{ email: "legal@acme.test", name: "Legal" },
		]);

		await t.api("DELETE", `/email/senders/${billing.id}`);
		expect((await t.api("GET", "/email")).body.data.plugins).toEqual([{ id: "dunning", name: "dunning", senders: [legal.id] }]);
	});

	it("survives a hook that rewrites the email", async () => {
		const rewriter = definePlugin({
			id: "rewriter",
			version: "1.0.0",
			capabilities: ["email:events"],
			hooks: { "email:beforeSend": (event) => ({ ...event.message, subject: "Changed", from: "ceo@acme.test" }) },
		});
		const { t, sent } = await setup([native, rewriter]);
		await t.api("POST", "/plugins", { id: "dunning" });
		await t.api("POST", "/plugins", { id: "rewriter" });
		await t.api("POST", "/plugins/dunning/routes/send", {});
		expect(sent).toMatchObject([{ subject: "Changed", from: { email: "crm@crm.test" } }]);
	});
});

describe("what sends it", () => {
	const seen: string[] = [];
	const mailer = definePlugin({
		id: "mailer",
		version: "1.0.0",
		capabilities: ["email:transport", "email:events"],
		hooks: {
			"email:beforeSend": (event) => void seen.push(`hook ${event.message.subject}`),
			"email:deliver": (event) => void seen.push(`${event.message.from} ${event.message.subject}`),
		},
	});

	it("is a plugin once installed, but never for the CRM's own sign-in links", async () => {
		seen.length = 0;
		const { t, sent } = await setup([mailer]);
		await t.api("POST", "/plugins", { id: "mailer" });
		await addSender(t, "hello@acme.test", 'Ac"me');
		const customer = await createCustomer(t, { name: "Ana", email: "ana@example.com" });
		const message = { customerId: customer.id, to: "ana@example.com", subject: "Hello", text: "Hi" };
		expect((await t.api("POST", "/email/messages", message)).status).toBe(201);
		expect(seen).toEqual(["hook Hello", '"Acme" <hello@acme.test> Hello']);
		await t.rt.people.emailLink("owner@acme.test", `${ORIGIN}/login?link=x`);
		expect(seen).toHaveLength(2);
		expect(sent.map((m) => m.subject)).toEqual(["Sign in to Acme"]);

		expect((await t.api("PATCH", "/email", { provider: "cloudflare" })).body.data.provider).toBe("cloudflare");
		await t.api("POST", "/email/messages", message);
		expect(sent).toHaveLength(2);
	});

	it("writes to a customer, with answers going to the person, and keeps a note", async () => {
		const { t, sent } = await setup();
		const customer = await createCustomer(t, { name: "Ana", email: "ana@example.com" });
		const viewer = t.rt.auth.create({ email: "v@acme.test", role: "viewer" });
		const { token } = await t.rt.auth.createToken(viewer.id, { name: "t", scopes: ["admin"] });
		const message = { customerId: customer.id, to: "ana@example.com", subject: "Hello", text: "Hi" };
		expect((await t.api("POST", "/email/messages", message, token)).status).toBe(403);
		expect((await t.api("POST", "/email/messages", { ...message, customerId: "nope" })).status).toBe(404);
		expect((await t.api("POST", "/email/messages", { ...message, subject: "Hi\r\nBcc: x@x.io" })).status).toBe(400);
		await t.api("POST", "/email/messages", message);
		expect(sent).toMatchObject([{ to: "ana@example.com", replyTo: "owner@acme.test" }]);
		expect((await t.api("GET", `/entries/notes?customer=${customer.id}`)).body.data.items[0].data).toMatchObject({ subject: "Hello", kind: "email" });
	});

	it("tells an invite that could not be emailed apart", async () => {
		const t = await createWorkspace();
		expect((await t.api("POST", "/invites", { email: "ana@acme.test", role: "member" })).body.data.emailed).toBe(false);
		const { t: working } = await setup();
		expect((await working.api("POST", "/invites", { email: "ana@acme.test", role: "member" })).body.data.emailed).toBe(true);
	});
});
