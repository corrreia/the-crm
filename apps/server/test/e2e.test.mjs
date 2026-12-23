// End-to-end against the real runtime: cf dev (workerd) with the workspace's and
// customers' Durable Objects, D1 and the Worker Loader sandbox.
// Run: pnpm --filter @the-crm/server e2e
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import { request } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";

const PORT = 18787 + Math.floor(Math.random() * 1000);
const PERSIST = `.wrangler/e2e-${PORT}`;
let server;
let token;

before(async () => {
	server = spawn("npx", ["cf", "dev", "--", "--persist-to", PERSIST, "--port", String(PORT), "--ip", "127.0.0.1", "--inspector-port", String(PORT + 1), "--var", `AUTH_SECRET:${randomBytes(32).toString("hex")}`, "--var", "EMAIL_FROM:crm@crm.test", "--var", `ENCRYPTION_KEY:crm_enc_v1_${randomBytes(32).toString("base64url")}`], {
		cwd: new URL("..", import.meta.url).pathname,
		stdio: ["ignore", "pipe", "pipe"],
		// Own process group, so teardown reaches workerd and not just npx.
		detached: true,
	});
	await new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("cf dev did not start")), 90_000);
		const onData = (chunk) => {
			if (String(chunk).includes("Ready on")) {
				clearTimeout(timer);
				resolve();
			}
		};
		server.stdout.on("data", onData);
		server.stderr.on("data", onData);
	});
});

after(async () => {
	if (server?.pid) process.kill(-server.pid, "SIGTERM");
	await wait(500);
	rmSync(new URL(`../${PERSIST}`, import.meta.url), { recursive: true, force: true });
});

/** One browser-like request; fetch() would follow redirects and hide cookies. */
function raw(method, path, { headers = {}, body } = {}) {
	return new Promise((resolve, reject) => {
		const req = request({ host: "127.0.0.1", port: PORT, method, path, headers }, (res) => {
			const chunks = [];
			res.on("data", (c) => chunks.push(c));
			res.on("end", () => {
				const text = Buffer.concat(chunks).toString("utf8");
				let json = null;
				try {
					json = JSON.parse(text);
				} catch {}
				resolve({ status: res.statusCode, headers: res.headers, text, body: json });
			});
		});
		req.on("error", reject);
		if (body !== undefined) req.write(body);
		req.end();
	});
}

function call(method, path, body, auth = token) {
	const headers = {};
	if (auth) headers.authorization = `Bearer ${auth}`;
	if (body !== undefined) headers["content-type"] = "application/json";
	return raw(method, path, { headers, body: body === undefined ? undefined : JSON.stringify(body) });
}
const api = (method, path, body, auth) => call(method, `/api${path}`, body, auth);
const ORIGIN = `http://127.0.0.1:${PORT}`;
/** What a browser on the app sends, with the cookies it was given. */
const fromApp = (method, path, body, cookie) =>
	raw(method, path, { headers: { origin: ORIGIN, "x-crm-request": "1", ...(body && { "content-type": "application/json" }), ...(cookie && { cookie }) }, body: body && JSON.stringify(body) });
const cookies = (res) => (res.headers["set-cookie"] ?? []).map((c) => c.split(";")[0]).join("; ");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Durable Object databases the CRM wrote to; miniflare makes a file for every object it addresses. */
function databases(className) {
	const dir = new URL(`../${PERSIST}/v3/do/the-crm-${className}`, import.meta.url);
	let files;
	try {
		files = readdirSync(dir);
	} catch {
		return 0;
	}
	return files
		.filter((f) => f.endsWith(".sqlite") && f !== "metadata.sqlite")
		.filter((f) => {
			const db = new DatabaseSync(new URL(f, `${dir.href}/`), { readOnly: true });
			try {
				return db.prepare(`SELECT 1 FROM sqlite_master WHERE name = '_crm_meta'`).all().length > 0;
			} finally {
				db.close();
			}
		}).length;
}

test("a new deployment opens on its setup, which makes the first admin", async () => {
	const home = await raw("GET", "/");
	assert.deepEqual([home.status, home.headers.location], [302, `${ORIGIN}/setup`]);
	assert.equal((await raw("GET", "/setup")).status, 200);
	assert.equal((await call("GET", "/api/app", undefined, null)).status, 503);
	const input = { name: "E2E Lda", template: "telecom-pt", email: "owner@e2e.test", ownerName: "Owner" };
	const unknown = await fromApp("POST", "/api/setup", { ...input, template: "bakery" });
	assert.match(unknown.body.error.message, /Unknown template; use one of essentials, billing, telecom-pt/);
	const res = await fromApp("POST", "/api/setup", input);
	assert.equal(res.status, 201, res.text);
	assert.equal((await fromApp("POST", "/api/setup", input)).status, 409);

	const entered = await fromApp("POST", "/api/auth/enter", { key: res.body.data.key });
	assert.equal(entered.status, 200, entered.text);
	const cookie = cookies(entered);
	assert.match(cookie, /crm\.session_token=/);
	assert.match(entered.headers["set-cookie"].join(), /HttpOnly/);
	const made = await fromApp("POST", "/api/tokens", { name: "e2e", scopes: ["admin"] }, cookie);
	assert.equal(made.status, 201, made.text);
	token = made.body.data.token;
	const app = await api("GET", "/app");
	assert.equal(app.body.data.user.role, "admin");
	assert.deepEqual(app.body.data.workspace, { name: "E2E Lda" });
});

test("the app is served from the root, behind a sign-in", async () => {
	const home = await raw("GET", "/c/customers");
	assert.equal(home.status, 302);
	assert.match(home.headers.location, /\/login\?redirect=%2Fc%2Fcustomers$/);
	// The app draws its own sign-in page.
	const login = await raw("GET", "/login");
	assert.equal(login.status, 200);
	assert.match(login.text, /<script type="module"/);

	const signIn = await fromApp("POST", "/api/auth/enter", { key: token });
	assert.equal(signIn.status, 200, signIn.text);
	const cookie = cookies(signIn);
	const page = await raw("GET", "/c/customers", { headers: { cookie } });
	assert.equal(page.status, 200);
	assert.match(page.text, /<script type="module"/);
	const app = await raw("GET", "/api/app", { headers: { cookie } });
	assert.ok(app.body.data.collections.some((c) => c.slug === "customers"));
	// Signed out, the same cookies open nothing once their few minutes of cache are left out.
	assert.equal((await fromApp("POST", "/api/auth/sign-out", {}, cookie)).status, 200);
	const kept = cookie.split("; ").filter((c) => !c.includes("session_data")).join("; ");
	assert.equal((await raw("GET", "/api/app", { headers: { cookie: kept } })).status, 401);
});

test("nobody can name themselves to the directory", async () => {
	const { id } = (await api("GET", "/users")).body.data.items[0];
	assert.equal((await raw("GET", "/api/app", { headers: { "x-crm-user": id } })).status, 401);
	assert.equal((await raw("GET", "/", { headers: { "x-crm-user": id } })).status, 302);
});

test("email leaves through the Worker's binding, from any address an admin adds", async () => {
	assert.deepEqual((await api("GET", "/sign-in", undefined, null)).body.data, { workspace: "E2E Lda", link: true, providers: [], access: false });
	assert.equal((await api("POST", "/email/test", {})).status, 200);
	const sender = await api("POST", "/email/senders", { email: "billing@e2e.test", name: "Billing" });
	assert.equal(sender.status, 201, sender.text);
	const sent = await api("POST", "/email/test", { sender: sender.body.data.id });
	assert.equal(sent.status, 200, sent.text);
	const link = await fromApp("POST", "/api/auth/sign-in/magic-link", { email: "owner@e2e.test", callbackURL: "/" });
	assert.deepEqual(link.body, { status: true }, link.text);
});

test("each customer gets its own Durable Object", async () => {
	const before = databases("CustomerDO");
	const ana = await api("POST", "/entries/customers", { data: { name: "Ana Silva", email: "ana@example.com" } });
	assert.equal(ana.status, 201, ana.text);
	const globex = await api("POST", "/entries/customers", { data: { name: "Globex", kind: "company" } });
	const contract = await api("POST", "/entries/contracts", {
		data: { number: "C-1", end_date: new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10), value: 1200 },
		customerId: globex.body.data.id,
	});
	assert.equal(contract.status, 201, contract.text);
	assert.equal(databases("CustomerDO"), before + 2);

	const full = await api("GET", `/entries/customers/${globex.body.data.id}?include=related`);
	assert.deepEqual(
		full.body.data.related.contracts.items.map((c) => c.id),
		[contract.body.data.id],
	);
	const listed = await api("GET", "/entries/contracts");
	assert.equal(listed.body.data.total, 1);
	const found = await api("GET", "/search?q=globex");
	assert.equal(found.body.data.items[0].title, "Globex");
});

test("custom fields reach existing customers", async () => {
	const field = await api("POST", "/schema/collections/customers/fields", { slug: "segment", label: "Segment", type: "text", indexed: true });
	assert.equal(field.status, 201, field.text);
	const [ana] = (await api("GET", "/entries/customers?q=ana")).body.data.items;
	const updated = await api("PATCH", `/entries/customers/${ana.id}`, { data: { segment: "smb" } });
	assert.equal(updated.status, 200, updated.text);
	assert.equal(updated.body.data.data.segment, "smb");
});

test("files stream to R2 and back, and only whole ones are kept", async () => {
	await api("POST", "/schema/collections/contracts/fields", { slug: "files", label: "Files", type: "file" });
	const customer = (await api("POST", "/entries/customers", { data: { name: "Filing" } })).body.data;
	// Larger than what one chunk or a small buffer carries.
	const bytes = randomBytes(6 * 1024 * 1024);
	const sent = await fetch(`${ORIGIN}/api/files?name=scan.pdf`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/pdf" }, body: bytes });
	assert.equal(sent.status, 201);
	const file = (await sent.json()).data;
	assert.equal(file.size, bytes.length);
	const contract = await api("POST", "/entries/contracts", { customerId: customer.id, data: { number: "CT-FILES", files: [file.id] } });
	assert.deepEqual(contract.body.data?.data.files, [file], JSON.stringify(contract.body));

	const path = `/api/entries/contracts/${contract.body.data.id}/files/${file.id}`;
	const back = await fetch(`${ORIGIN}${path}?inline=1`, { headers: { authorization: `Bearer ${token}` } });
	assert.match(back.headers.get("content-disposition"), /^inline/);
	assert.ok(Buffer.from(await back.arrayBuffer()).equals(bytes));
	assert.equal((await raw("GET", path)).status, 401);

	// The file goes with the customer, by the directory's alarm.
	await api("DELETE", `/entries/customers/${customer.id}?permanent=1`);
	assert.equal((await call("GET", path)).status, 404);
	const objects = () => {
		const dir = new URL(`../${PERSIST}/v3/r2/`, import.meta.url);
		return readdirSync(dir, { recursive: true }).filter((f) => String(f).includes("blobs/")).length;
	};
	for (let i = 0; i < 40 && objects() > 0; i++) await wait(250);
	assert.equal(objects(), 0);
});

test("sandboxed catalog plugins run through the bridge", async () => {
	for (const id of ["lead-scoring", "web-forms", "follow-ups"]) {
		const res = await api("POST", "/plugins", { id });
		assert.equal(res.status, 201, res.text);
		assert.equal(res.body.data.sandboxed, true);
	}
	// lead-scoring brings its own field.
	const customers = (await api("GET", "/schema")).body.data.collections.find((c) => c.slug === "customers");
	assert.equal(customers.fields.find((f) => f.slug === "lead_score")?.plugin, "lead-scoring");
	const created = await api("POST", "/entries/customers", { data: { name: "Bigcorp", kind: "company", email: "pat@bigcorp.com" } });
	// email 10 + business domain 15 + company 15
	assert.equal(created.body.data.data.lead_score, 40, created.text);

	const sweep = await api("POST", "/plugins/follow-ups/routes/run", {});
	assert.deepEqual(sweep.body.data, { checked: 1, created: 1 });
	const page = await api("POST", "/plugins/web-forms/routes/admin", { type: "page_load", page: "/" });
	assert.equal(page.body.data.blocks[0].type, "header");
});

test("a sandboxed plugin brings a collection, a panel and actions", async () => {
	assert.equal((await api("POST", "/plugins", { id: "support-tickets" })).status, 201);
	const tickets = (await api("GET", "/schema")).body.data.collections.find((c) => c.slug === "tickets");
	assert.equal(tickets?.plugin, "support-tickets");
	assert.equal((await api("DELETE", "/schema/collections/tickets")).body.error.code, "PLUGIN_OWNED");

	const customer = (await api("POST", "/entries/customers", { data: { name: "Helpdesk Lda", kind: "company" } })).body.data;
	const entry = { collection: "customers", id: customer.id };
	const panel = (body) => api("POST", "/plugins/support-tickets/routes/admin", { panel: "support", entry, ...body });
	assert.equal((await panel({ type: "panel_load" })).body.data.blocks[0].text, "No open tickets.");

	const opened = await panel({ type: "form_submit", action_id: "open", values: { subject: "Invoice is wrong", priority: "high" } });
	assert.equal(opened.body.data.toast.message, "Ticket opened", opened.text);
	const list = (await api("GET", `/entries/tickets?customer=${customer.id}`)).body.data;
	assert.equal(list.total, 1);
	assert.equal(list.items[0].data.priority, "high");

	const closed = await api("POST", "/plugins/support-tickets/routes/admin", {
		type: "entry_action",
		action: "close",
		entry: { collection: "tickets", id: list.items[0].id },
	});
	assert.deepEqual(closed.body.data.refresh, true, closed.text);
	assert.equal((await api("GET", `/entries/tickets/${list.items[0].id}`)).body.data.data.state, "closed");
	// The action is declared for tickets only.
	const wrong = await api("POST", "/plugins/support-tickets/routes/admin", { type: "entry_action", action: "close", entry });
	assert.equal(wrong.status, 404);
});

test("the telecom plugins work together: a port-in becomes a line, paying brings it back", async () => {
	for (const id of ["telco-lines", "number-portability", "multibanco", "pt-validation"]) {
		assert.equal((await api("POST", "/plugins", { id })).status, 201, id);
	}
	const bad = await api("POST", "/entries/customers", { data: { name: "Erro Lda", kind: "company", tax_id: "123456780" } });
	assert.equal(bad.body.error?.code, "SAVE_REJECTED", bad.text);
	const customer = (await api("POST", "/entries/customers", { data: { name: "Telco Lda", kind: "company", tax_id: "PT503504564", postal_code: "1050123" } })).body.data;
	assert.equal(customer.data.tax_id, "503504564");
	assert.equal(customer.data.postal_code, "1050-123");
	assert.equal((await api("POST", "/entries/services", { customerId: customer.id, data: { number: "951234567", kind: "mobile" } })).body.error?.code, "SAVE_REJECTED");

	// Requested from the customer's panel, then walked through to completion.
	const entry = { collection: "customers", id: customer.id };
	const requested = await api("POST", "/plugins/number-portability/routes/admin", {
		type: "form_submit", panel: "ports", entry, action_id: "request", values: { number: "+351 936 111 222", donor: "NOS" },
	});
	assert.equal(requested.body.data.toast.message, "Port-in requested", requested.text);
	const port = (await api("GET", `/entries/port_requests?customer=${customer.id}`)).body.data.items[0];
	assert.equal(port.data.number, "936111222");
	for (let i = 0; i < 3; i++) {
		const step = await api("POST", "/plugins/number-portability/routes/admin", { type: "entry_action", action: "advance", entry: { collection: "port_requests", id: port.id } });
		assert.equal(step.body.data.refresh, true, step.text);
	}
	const lines = (await api("GET", `/entries/services?customer=${customer.id}`)).body.data.items;
	assert.deepEqual(lines.map((l) => [l.data.number, l.data.state]), [["936111222", "active"]]);

	// Suspended for an unpaid invoice; paying it reactivates the line.
	await api("PATCH", `/entries/services/${lines[0].id}`, { data: { state: "suspended", suspended_reason: "non_payment" } });
	const invoice = (await api("POST", "/entries/invoices", { customerId: customer.id, data: { number: "FT 1", state: "overdue", total: 104.8 } })).body.data;
	const ref = await api("POST", "/plugins/multibanco/routes/admin", { type: "entry_action", action: "reference", entry: { collection: "invoices", id: invoice.id } });
	assert.match(ref.body.data.toast.message, /^Ent\. 21734 Ref\. 512 \d{3} \d{3} €104\.80$/, ref.text);
	await api("POST", "/plugins/multibanco/routes/admin", { type: "entry_action", action: "paid", entry: { collection: "invoices", id: invoice.id } });
	assert.equal((await api("GET", `/entries/services/${lines[0].id}`)).body.data.data.state, "active");
});

test("a customer's page: layout, plugin alerts and the timeline", async () => {
	const saved = await api("PATCH", "/schema/collections/customers", {
		layout: { highlights: ["kind", "email"], panels: [{ key: "telco-lines/lines", place: "hidden" }] },
	});
	assert.deepEqual(saved.body.data.layout.highlights, ["kind", "email"], saved.text);
	assert.equal((await api("PATCH", "/schema/collections/customers", { layout: { highlights: ["nope"] } })).body.error?.code, "VALIDATION_ERROR");
	const invoices = (await api("GET", "/schema")).body.data.collections.find((c) => c.slug === "invoices");
	assert.equal(invoices.layout.timelineField, "issued_at");

	assert.equal((await api("POST", "/plugins", { id: "network-outages" })).status, 201);
	const customer = (await api("POST", "/entries/customers", { data: { name: "Timeline Lda", kind: "company", postal_code: "4450-001" } })).body.data;
	await api("POST", "/entries/outages", { data: { title: "Fiber cut", postal_prefixes: "4450, 4460", services: ["fiber"] } });
	await api("POST", "/entries/invoices", { customerId: customer.id, data: { number: "FT 2", state: "issued", issued_at: "2026-01-10", total: 10 } });
	await api("POST", "/entries/notes", { customerId: customer.id, data: { subject: "Called", kind: "call", occurred_at: "2026-03-01T10:00:00Z" } });
	await api("POST", "/entries/invoices", { customerId: customer.id, data: { number: "FT 3", state: "issued", issued_at: "2026-02-10", total: 10 } });

	const alerts = (await api("GET", `/entries/customers/${customer.id}/alerts`)).body.data.alerts;
	assert.deepEqual(alerts.map((a) => [a.pluginId, a.title, a.tone]), [["network-outages", "Fiber cut", "danger"]]);

	const timeline = (await api("GET", `/entries/customers/${customer.id}/timeline?limit=2`)).body.data;
	assert.deepEqual(timeline.items.map((i) => i.entry.title), ["Called", "FT 3"]);
	assert.equal(timeline.more, true);
	assert.equal((await api("GET", `/entries/invoices/${timeline.items[1].entry.id}/timeline`)).status, 404);
});

test("an assistant registers itself, a person approves it, and it gets in", async () => {
	const origin = ORIGIN;
	const refused = await raw("POST", "/api/mcp", { body: "{}" });
	assert.equal(refused.status, 401);
	const metadata = await raw("GET", new URL(/resource_metadata="([^"]+)"/.exec(refused.headers["www-authenticate"])[1]).pathname);
	assert.equal(metadata.body.resource, `${origin}/api/mcp`);
	const server = (await raw("GET", "/.well-known/oauth-authorization-server")).body;
	assert.equal(server.issuer, origin);

	const json = { "content-type": "application/json" };
	const redirect_uri = "http://127.0.0.1:5555/callback";
	const client = await raw("POST", new URL(server.registration_endpoint).pathname, { headers: json, body: JSON.stringify({ client_name: "E2E", redirect_uris: [redirect_uri] }) });
	assert.equal(client.status, 201, client.text);

	const verifier = randomBytes(32).toString("base64url");
	const params = { response_type: "code", client_id: client.body.client_id, redirect_uri, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", scope: "read" };
	const page = `/oauth/authorize?${new URLSearchParams(params)}`;
	const signedOut = await raw("GET", page, { headers: { accept: "text/html" } });
	assert.equal(signedOut.status, 302);
	assert.equal(new URL(signedOut.headers.location, origin).searchParams.get("redirect"), page);

	const cookie = cookies(await fromApp("POST", "/api/auth/enter", { key: token }));
	const shown = await raw("GET", page, { headers: { accept: "text/html", cookie } });
	assert.equal(shown.headers["x-frame-options"], "DENY");
	const approved = await raw("POST", "/api/oauth/authorize", { headers: { ...json, cookie, "x-crm-request": "1" }, body: JSON.stringify({ params, scope: "read", approve: true }) });
	const code = new URL(approved.body.data.redirect).searchParams.get("code");
	const form = new URLSearchParams({ grant_type: "authorization_code", code, client_id: params.client_id, redirect_uri, code_verifier: verifier }).toString();
	const tokens = await raw("POST", "/api/oauth/token", { headers: { "content-type": "application/x-www-form-urlencoded" }, body: form });
	assert.equal(tokens.status, 200, tokens.text);
	const list = await api("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, tokens.body.access_token);
	assert.deepEqual(list.body.result.tools.map((t) => [t.name, t.annotations.readOnlyHint]), [["codemode", true]]);
	assert.match(list.body.result.tools[0].description, /entries_list/);
	assert.doesNotMatch(list.body.result.tools[0].description, /entries_create/);
	const access = tokens.body.access_token;
	assert.equal((await api("GET", "/connect/entries/customers", undefined, access)).status, 200);
	assert.equal((await api("POST", "/connect/entries/customers", { data: { name: "No" } }, access)).status, 403);
	assert.equal((await api("GET", "/connect/tokens", undefined, access)).status, 404);
	assert.equal((await api("GET", "/entries/customers", undefined, access)).status, 403);
	assert.equal((await raw("GET", "/api/connect/entries/customers", { headers: { cookie } })).status, 401);
});

test("an assistant works over MCP by writing code, with plugins' tools running in their sandbox", async () => {
	const run = async (code) => {
		const res = await api("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "codemode", arguments: { code } } });
		assert.equal(res.status, 200, res.text);
		assert.ok(res.body.result, res.text);
		return { isError: res.body.result.isError === true, text: res.body.result.content[0].text };
	};
	const { tools } = (await api("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" })).body.result;
	assert.deepEqual(tools.map((t) => t.name), ["codemode"]);
	assert.ok(tools[0].description.length <= 5000, String(tools[0].description.length));

	const soon = new Date(Date.now() - 350 * 86_400_000).toISOString().slice(0, 10);
	const worked = await run(`async () => {
		const customer = await crm.entries_create({ collection: "customers", data: { name: "Assistida Lda" } });
		const invoice = await crm.entries_create({ collection: "invoices", customerId: customer.id, data: { number: "FT 77", state: "issued", total: 20 } });
		const first = await crm.multibanco__create_reference({ invoiceId: invoice.id });
		const again = await crm.multibanco__create_reference({ invoiceId: invoice.id });
		const missing = await crm.multibanco__create_reference({ invoiceId: "nope" }).catch((e) => e.message);
		await crm.entries_create({ collection: "contracts", customerId: customer.id, data: { number: "CT 77", state: "active", start_date: "${soon}", loyalty_months: 12, benefits_value: 120 } });
		const ending = await crm.loyalty_period__ending_soon({ days: 60 });
		return { first, again, missing, ending: ending.contracts.some((c) => c.customerId === customer.id && c.charge > 0) };
	}`);
	assert.ok(!worked.isError, worked.text);
	const { first, again, missing, ending } = JSON.parse(worked.text);
	assert.match(first.reference, /^512\d{6}$/);
	assert.deepEqual(again, first);
	assert.match(missing, /No such invoice/);
	assert.ok(ending);

	const described = await run(`return codemode.describe((await codemode.search("line state")).results[0].path)`);
	assert.match(described.text, /crm\.telco_lines__set_line_state/);

	// Nothing but the CRM is in reach, and bad code only fails itself.
	// Endless loops are left out: the CPU limit that ends them is Cloudflare's, and workerd alone does not apply it.
	const [network, syntax, env, big] = await Promise.all([
		run(`return (await fetch("https://example.com")).status`),
		run("return ((("),
		run(`return Object.keys((await import("cloudflare:workers")).env)`),
		run(`return "x".repeat(100000)`),
	]);
	assert.ok(network.isError, network.text);
	assert.ok(syntax.isError, syntax.text);
	assert.ok(env.isError || env.text === "[]", env.text);
	assert.ok(big.text.length < 41_000 && /TRUNCATED/.test(big.text), String(big.text.length));
	assert.equal((await run("return 1")).text, "1");

	const spec = await api("GET", "/openapi.json");
	assert.ok(spec.body.components.schemas.services_Create.properties.iccid);
	assert.ok(spec.body.paths["/plugins/multibanco/routes/reference"]);
});

test("public plugin routes accept form posts with CORS", async () => {
	const res = await raw("POST", "/api/plugins/web-forms/routes/submit", {
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: "name=Form+Lead&email=form%40lead.io&company=Lead+Lda&message=hi",
	});
	assert.equal(res.status, 200, res.text);
	assert.equal(res.headers["access-control-allow-origin"], "*");
	const company = await api("GET", `/entries/customers?q=${encodeURIComponent("Lead Lda")}`);
	assert.equal(company.body.data.items[0].data.kind, "company");
	const contacts = await api("GET", `/entries/contacts?customer=${company.body.data.items[0].id}`);
	assert.equal(contacts.body.data.items[0].data.email, "form@lead.io");
});

test("after hooks are delivered by the Durable Object alarm", async () => {
	let done = [];
	for (let i = 0; i < 20 && !done.length; i++) {
		await wait(250);
		done = (await api("GET", "/events?status=done")).body.data.items;
	}
	assert.ok(done.some((e) => e.pluginId === "audit-log" && e.event === "entry:afterSave"));
});

test("a sandboxed plugin has no network and no undeclared APIs", async () => {
	const code = `export default { routes: { async probe(ctx) {
		let net; try { await fetch("https://example.com"); net = "open"; } catch { net = "closed"; }
		return { net, entries: typeof ctx.entries, http: typeof ctx.http };
	} } };`;
	const up = await api("POST", "/plugins", { manifest: { id: "probe", version: "1.0.0", routes: ["probe"] }, code });
	assert.equal(up.status, 201, up.text);
	const res = await api("POST", "/plugins/probe/routes/probe", {});
	assert.deepEqual(res.body.data, { net: "closed", entries: "undefined", http: "undefined" });
});

test("a plugin's unique index and secrets work in the real database", async () => {
	const code = `export default { routes: {
		put: async (ctx) => { await ctx.storage.refs.put(ctx.input.id, { n: ctx.input.n, m: 1 }); return { ok: true }; },
		key: async (ctx) => ({ key: await ctx.settings.get("key") }),
	} };`;
	const manifest = { id: "uniq", version: "1.0.0", routes: ["put", "key"], storage: { refs: { uniqueIndexes: [["n", "m"]] } }, settings: { key: { type: "secret", label: "Key" } } };
	const up = await api("POST", "/plugins", { manifest, code });
	assert.equal(up.status, 201, up.text);
	const put = (id, n) => api("POST", "/plugins/uniq/routes/put", { id, n });
	assert.equal((await put("a", 1)).status, 200);
	const clash = await put("b", 1);
	assert.deepEqual([clash.status, clash.body.error.code], [409, "UNIQUE_CONFLICT"], clash.text);
	assert.equal((await put("b", 2)).status, 200);
	const saved = await api("PATCH", "/plugins/uniq/settings", { values: { key: "s3cret" } });
	assert.deepEqual(saved.body.data.secretsSet, { key: true });
	assert.equal((await api("POST", "/plugins/uniq/routes/key", {})).body.data.key, "s3cret");
	assert.equal((await api("DELETE", "/plugins/uniq")).status, 200);
});
