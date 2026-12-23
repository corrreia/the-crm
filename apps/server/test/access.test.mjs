// The Worker behind Cloudflare Access: a local server stands in for the team's
// keys, and requests carry the token Access would add.
import { spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { rmSync } from "node:fs";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";

const PORT = 20787 + Math.floor(Math.random() * 1000);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const PERSIST = `.wrangler/e2e-access-${PORT}`;
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const team = createServer((_, res) => res.setHeader("content-type", "application/json").end(JSON.stringify({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k", alg: "RS256" }] })));
let issuer;
let server;

before(async () => {
	await new Promise((resolve) => team.listen(0, "127.0.0.1", resolve));
	issuer = `http://127.0.0.1:${team.address().port}`;
	const vars = [`ACCESS_TEAM_DOMAIN:${issuer}`, "ACCESS_AUD:crm", `AUTH_SECRET:${randomBytes(32).toString("hex")}`, `ENCRYPTION_KEY:crm_enc_v1_${randomBytes(32).toString("base64url")}`];
	server = spawn("npx", ["cf", "dev", "--", "--persist-to", PERSIST, "--port", String(PORT), "--ip", "127.0.0.1", "--inspector-port", String(PORT + 1001), ...vars.flatMap((v) => ["--var", v])], {
		cwd: new URL("..", import.meta.url).pathname,
		stdio: ["ignore", "pipe", "pipe"],
		detached: true,
	});
	await new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("cf dev did not start")), 90_000);
		const onData = (chunk) => {
			if (!String(chunk).includes("Ready on")) return;
			clearTimeout(timer);
			resolve();
		};
		server.stdout.on("data", onData);
		server.stderr.on("data", onData);
	});
});

after(async () => {
	if (server?.pid) process.kill(-server.pid, "SIGTERM");
	team.close();
	await new Promise((r) => setTimeout(r, 500));
	rmSync(new URL(`../${PERSIST}`, import.meta.url), { recursive: true, force: true });
});

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
function as(email) {
	const input = `${b64({ alg: "RS256", kid: "k" })}.${b64({ email, iss: issuer, aud: ["crm"], exp: Math.floor(Date.now() / 1000) + 600 })}`;
	return { "cf-access-jwt-assertion": `${input}.${sign("sha256", Buffer.from(input), privateKey).toString("base64url")}` };
}
const go = (path, headers = {}, body) =>
	fetch(`${ORIGIN}${path}`, { method: body ? "POST" : "GET", redirect: "manual", headers: { "x-crm-request": "1", ...(body && { "content-type": "application/json" }), ...headers }, body: body && JSON.stringify(body) });
const data = async (res) => (await res.json()).data;

test("Access signs people in, from the setup on", async () => {
	const boss = as("boss@acme.test");
	const form = { name: "Acme", ownerName: "Boss", email: "typo@acme.test" };
	assert.equal((await go("/api/setup", { "x-crm-email": "evil@else.test" }, form)).status, 403);
	assert.equal((await data(await go("/api/setup", boss))).email, "boss@acme.test");
	assert.equal((await go("/api/setup", boss, form)).status, 201);

	const page = await go("/c/customers", boss);
	assert.equal(page.status, 200);
	const app = await data(await go("/api/app", boss));
	assert.deepEqual([app.access, app.user.email, app.user.role], [true, "boss@acme.test", "admin"]);

	assert.equal((await go("/api/invites", boss, { email: "rui@acme.test", role: "member" })).status, 201);
	const invited = await go("/login?invite=x&redirect=%2Fc%2Fcustomers", as("rui@acme.test"));
	assert.deepEqual([invited.status, invited.headers.get("location")], [302, `${ORIGIN}/c/customers`]);
	assert.equal((await go("/login?redirect=https%3A%2F%2Fevil.test%2F", boss)).headers.get("location"), `${ORIGIN}/`);
});

test("nobody else gets in", async () => {
	const stranger = await go("/login", as("stranger@else.test"));
	assert.match(stranger.headers.get("location"), /\/login\?error=NO_ACCOUNT$/);
	assert.equal((await go("/login?error=NO_ACCOUNT", as("stranger@else.test"))).status, 200);
	assert.match((await go("/login")).headers.get("location"), /\/login\?error=ACCESS_REQUIRED$/);
	assert.match((await go("/")).headers.get("location"), /\/login$/);

	const { user } = await data(await go("/api/app", as("boss@acme.test")));
	assert.equal((await go("/api/app", { "x-crm-user": user.id })).status, 401);
	assert.equal((await go("/api/auth/enter", {}, { key: "x" })).status, 404);
});
