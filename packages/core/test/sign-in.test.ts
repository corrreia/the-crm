import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { getMigrations } from "better-auth/db/migration";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleRequest, USER_HEADER } from "../src/api/router.js";
import type { EmailTransport } from "../src/email/mailer.js";
import { AUTH_MIGRATIONS, authOptions, createSignIn, endSessions, github, google, microsoft, migrateAuth, type SignInProvider } from "../src/sign-in/index.js";
import { microsoftAddress } from "../src/sign-in/providers.js";
import { nodeD1 } from "../src/testing/node-sqlite.js";
import { createWorkspace, ORIGIN, type TestWorkspace } from "./helpers.js";

const HOST = new URL(ORIGIN).hostname;
const SECRET = "s".repeat(40);
const b64 = (data: Uint8Array | string) => Buffer.from(data).toString("base64url");
const sha = (data: Uint8Array | string) => createHash("sha256").update(data).digest();

/** What a browser and its authenticator answer, for one ES256 key. */
class Authenticator {
	private readonly keys: { privateKey: KeyObject; publicKey: KeyObject } = generateKeyPairSync("ec", { namedCurve: "P-256" });
	readonly id = Buffer.from(crypto.getRandomValues(new Uint8Array(16)));
	counter = 0;

	private credential() {
		return { id: b64(this.id), rawId: b64(this.id), type: "public-key", clientExtensionResults: {} };
	}

	private authData(host: string, flags: number, extra: Buffer = Buffer.alloc(0)) {
		const counter = Buffer.alloc(4);
		counter.writeUInt32BE(this.counter);
		return Buffer.concat([sha(host), Buffer.from([flags]), counter, extra]);
	}
	create(challenge: string, { origin = ORIGIN, host = HOST, flags = 0x45 } = {}) {
		const jwk = this.keys.publicKey.export({ format: "jwk" });
		// COSE key: {1: 2, 3: -7, -1: 1, -2: x, -3: y}
		const cose = Buffer.concat([Buffer.from([0xa5, 1, 2, 3, 0x26, 0x20, 1, 0x21, 0x58, 32]), Buffer.from(jwk.x!, "base64url"), Buffer.from([0x22, 0x58, 32]), Buffer.from(jwk.y!, "base64url")]);
		const data = this.authData(host, flags, Buffer.concat([Buffer.alloc(16), Buffer.from([0, 16]), this.id, cose]));
		const text = (s: string) => Buffer.concat([Buffer.from([0x60 + s.length]), Buffer.from(s)]);
		const attestation = Buffer.concat([Buffer.from([0xa3]), text("fmt"), text("none"), text("attStmt"), Buffer.from([0xa0]), text("authData"), Buffer.from([0x58, data.length]), data]);
		return { ...this.credential(), response: { clientDataJSON: b64(JSON.stringify({ type: "webauthn.create", challenge, origin })), attestationObject: b64(attestation), transports: ["internal"] } };
	}
	get(challenge: string, { origin = ORIGIN, host = HOST, flags = 0x05 } = {}) {
		const client = JSON.stringify({ type: "webauthn.get", challenge, origin });
		const data = this.authData(host, flags);
		return { ...this.credential(), response: { clientDataJSON: b64(client), authenticatorData: b64(data), signature: b64(sign("sha256", Buffer.concat([data, sha(client)]), this.keys.privateKey)) } };
	}
}

type Site = TestWorkspace & { fetch: (request: Request) => Promise<Response>; database: ReturnType<typeof nodeD1>; sent: Array<Parameters<EmailTransport["send"]>[0]> };

/** The workspace behind its front door, wired the way the Worker does it. */
async function open(opts: { providers?: SignInProvider[]; from?: string | null } = {}): Promise<Site> {
	const database = nodeD1();
	const sent: Site["sent"] = [];
	const t = await createWorkspace({
		email: { id: "cloudflare", label: "Cloudflare Email", from: opts.from === undefined ? "crm@crm.test" : opts.from, send: async (m) => void sent.push(m) },
		endSessions: (userId) => endSessions(database, userId),
	});
	const signIn = createSignIn({ database, secret: SECRET, door: t.rt.people, providers: opts.providers });
	const fetch = async (request: Request) => {
		if (new URL(request.url).pathname.startsWith("/api/auth/")) return signIn.handle(request);
		const { userId } = await signIn.session(request);
		if (userId) request.headers.set(USER_HEADER, userId);
		return handleRequest(t.rt, request);
	};
	return { ...t, fetch, database, sent };
}

let visitors = 0;
/** A browser on the workspace's page: keeps cookies and sends what the app sends. */
function browser(t: Site) {
	const jar = new Map<string, string>();
	const ip = `203.0.113.${++visitors % 250}`;
	const send = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
		const cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
		const res = await t.fetch(
			new Request(new URL(path, ORIGIN), {
				method,
				headers: { "x-crm-request": "1", "cf-connecting-ip": ip, origin: ORIGIN, ...(cookie && { cookie }), ...(body !== undefined && { "content-type": "application/json" }), ...headers },
				body: body === undefined ? undefined : JSON.stringify(body),
			}),
		);
		for (const line of res.headers.getSetCookie()) {
			const [pair, ...attributes] = line.split("; ");
			const at = pair!.indexOf("=");
			if (attributes.includes("Max-Age=0")) jar.delete(pair!.slice(0, at));
			else jar.set(pair!.slice(0, at), pair!.slice(at + 1));
		}
		return { status: res.status, location: res.headers.get("location"), body: (await res.json().catch(() => null)) as any };
	};
	const enter = (key: string, name?: string) => send("POST", "/api/auth/enter", { key, name });
	return { jar, send, enter, who: async () => (await send("GET", "/api/account")).body.data?.user.email as string | undefined };
}
type Browser = ReturnType<typeof browser>;

const inviteKey = async (t: Site, email: string, role = "member") => new URL((await t.api("POST", "/invites", { email, role })).body.data.url).searchParams.get("invite")!;

async function addPasskey(b: Browser, device: Authenticator, by: Browser = b) {
	const { challenge } = (await b.send("GET", "/api/auth/passkey/generate-register-options")).body;
	return by.send("POST", "/api/auth/passkey/verify-registration", { response: device.create(challenge), name: "Laptop" });
}
async function usePasskey(b: Browser, device: Authenticator, wrong: Parameters<Authenticator["get"]>[1] = {}) {
	const { challenge } = (await b.send("GET", "/api/auth/passkey/generate-authenticate-options")).body;
	return b.send("POST", "/api/auth/passkey/verify-authentication", { response: device.get(challenge, wrong) });
}
async function withPasskey(t: Site) {
	const b = browser(t);
	expect((await b.enter(t.token)).status).toBe(200);
	const device = new Authenticator();
	const added = await addPasskey(b, device);
	expect(added.status, JSON.stringify(added.body)).toBe(200);
	return { b, device, id: added.body.id as string };
}

afterEach(() => vi.unstubAllGlobals());

describe("the auth database", () => {
	it("has every table and column the installed Better Auth wants", async () => {
		const database = nodeD1();
		await migrateAuth(database);
		const providers = [google({ clientId: "a", clientSecret: "b" })!];
		const wanted = await getMigrations(authOptions({ database, secret: SECRET, door: {} as never, providers }, ORIGIN));
		expect(await wanted.compileMigrations()).toBe(";");
	});

	it("is brought up to date once, however many Workers start together", async () => {
		const database = nodeD1();
		await Promise.all([migrateAuth(database), migrateAuth(database)]);
		await migrateAuth(database);
		expect(database.sqlite.prepare("SELECT COUNT(*) AS n FROM _crm_migrations").get()).toEqual({ n: AUTH_MIGRATIONS.length });
	});
});

describe("passkeys", () => {
	it("are added from a session and sign somebody in on their own", async () => {
		const t = await open();
		const { device } = await withPasskey(t);
		const other = browser(t);
		expect((await usePasskey(other, device)).status).toBe(200);
		expect(await other.who()).toBe("owner@acme.test");
	});

	it("refuse another site and a missing gesture", async () => {
		const t = await open();
		const { device } = await withPasskey(t);
		const b = browser(t);
		expect((await usePasskey(b, device, { origin: "https://evil.acme.test" })).status).toBeGreaterThanOrEqual(400);
		expect((await usePasskey(b, device, { host: "evil.acme.test" })).status).toBeGreaterThanOrEqual(400);
		// Present, but not verified: whoever holds the device could be anyone.
		expect((await usePasskey(b, device, { flags: 0x01 })).status).toBeGreaterThanOrEqual(400);
		expect(await b.who()).toBeUndefined();
	});

	it("belong to a person: nobody else can finish, remove or use what was removed", async () => {
		const t = await open();
		const { b, device, id } = await withPasskey(t);
		const ana = browser(t);
		await ana.enter(await inviteKey(t, "ana@acme.test", "admin"), "Ana");
		expect((await addPasskey(b, new Authenticator(), ana)).status).toBeGreaterThanOrEqual(400);
		expect((await ana.send("POST", "/api/auth/passkey/delete-passkey", { id })).status).toBeGreaterThanOrEqual(400);
		expect((await b.send("POST", "/api/auth/passkey/delete-passkey", { id })).status).toBe(200);
		expect((await usePasskey(browser(t), device)).status).toBeGreaterThanOrEqual(400);
	});

	it("can't be added without a session", async () => {
		const t = await open();
		expect((await browser(t).send("GET", "/api/auth/passkey/generate-register-options", undefined, { authorization: `Bearer ${t.token}` })).status).toBe(401);
	});
});

describe("sessions", () => {
	it("end at once when somebody is disabled, and stay ended when they are enabled again", async () => {
		const t = await open();
		const { b, device } = await withPasskey(t);
		const second = t.rt.auth.create({ email: "second@acme.test", role: "admin" });
		const { token } = await t.rt.auth.createToken(second.id, { name: "x", scopes: ["admin"] });
		const owner = t.rt.auth.byEmail("owner@acme.test")!;
		expect((await t.api("PATCH", `/users/${owner.id}`, { disabled: true }, token)).status).toBe(200);
		expect((await b.send("GET", "/api/app")).status).toBe(401);
		expect((await usePasskey(browser(t), device)).body.code).toBe("ACCOUNT_DISABLED");
		await t.api("PATCH", `/users/${owner.id}`, { disabled: false }, token);
		// Past the minutes a cookie vouches for itself.
		b.jar.delete("__Secure-crm.session_data");
		expect(await b.who()).toBeUndefined();
		expect((await usePasskey(b, device)).status).toBe(200);
	});

	it("write only from the app, and end with a sign-out", async () => {
		const t = await open();
		const b = browser(t);
		await b.enter(t.token);
		expect((await b.send("PATCH", "/api/account", { name: "O" }, { "x-crm-request": "" })).body.error.code).toBe("CSRF_REJECTED");
		expect((await b.send("PATCH", "/api/account", { name: "O" })).status).toBe(200);
		expect((await b.send("POST", "/api/auth/sign-out", {}, { origin: "https://evil.test" })).status).toBe(403);
		const kept = new Map(b.jar);
		await b.send("POST", "/api/auth/sign-out", {});
		expect(await b.who()).toBeUndefined();
		for (const [k, v] of kept) if (!k.endsWith("session_data")) b.jar.set(k, v);
		expect(await b.who()).toBeUndefined();
	});
});

describe("keys", () => {
	it("an invite makes a person, once, with the role it was sent with", async () => {
		const t = await open();
		const key = await inviteKey(t, "ana@acme.test", "manager");
		const ana = browser(t);
		expect((await ana.enter(key, "Ana")).status).toBe(200);
		expect((await ana.send("GET", "/api/account")).body.data.user).toMatchObject({ email: "ana@acme.test", name: "Ana", role: "manager" });
		expect((await browser(t).enter(key)).body.code).toBe("INVALID_LINK");
	});

	it("a link from an admin works once; a token needs the admin scope", async () => {
		const t = await open();
		const owner = t.rt.auth.byEmail("owner@acme.test")!;
		const { url } = (await t.api("POST", `/users/${owner.id}/sign-in-link`, {})).body.data;
		const key = new URL(url).searchParams.get("key")!;
		const b = browser(t);
		expect((await b.enter(key)).status).toBe(200);
		expect(await b.who()).toBe("owner@acme.test");
		expect((await browser(t).enter(key)).status).toBe(400);
		const { token } = await t.rt.auth.createToken(owner.id, { name: "r", scopes: ["read", "write"] });
		expect((await browser(t).enter(token)).body.code).toBe("INVALID_TOKEN");
	});

	it("can't be posted by a form on another site, or guessed at speed", async () => {
		const t = await open();
		const form = await t.fetch(new Request(`${ORIGIN}/api/auth/enter`, { method: "POST", headers: { origin: "https://evil.test", "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" }, body: `key=${t.token}` }));
		expect(form.status).toBeGreaterThanOrEqual(400);
		expect(form.headers.getSetCookie().join()).not.toContain("session_token");
		const b = browser(t);
		const tries = [];
		for (let i = 0; i < 25; i++) tries.push((await b.enter(`guess-${i}`)).status);
		expect(tries.at(0)).toBe(400);
		expect(tries.at(-1)).toBe(429);
	});
});

describe("a link by email", () => {
	const ask = (b: Browser, email: string, callbackURL = "/") => b.send("POST", "/api/auth/sign-in/magic-link", { email, callbackURL, errorCallbackURL: "/login" });
	const linkIn = (text: string) => new URL(/https:\/\/\S+/.exec(text)![0]);

	it("opens the app, asks for a click, and signs in once", async () => {
		const t = await open();
		const b = browser(t);
		expect((await ask(b, "Owner@acme.test", "/c/customers")).body).toEqual({ status: true });
		const link = linkIn(t.sent[0]!.text);
		expect(link.pathname + "|" + link.searchParams.get("redirect")).toBe("/login|/c/customers");
		const verify = `/api/auth/magic-link/verify?${new URLSearchParams({ token: link.searchParams.get("link")!, callbackURL: "/c/customers", errorCallbackURL: "/login" })}`;
		expect((await b.send("GET", verify)).location).toMatch(/\/c\/customers$/);
		expect(await b.who()).toBe("owner@acme.test");
		expect((await browser(t).send("GET", verify)).location).toMatch(/\/login\?error=INVALID_TOKEN/);
	});

	it("answers a stranger the same and sends nothing; an invited address is let in", async () => {
		const t = await open();
		const b = browser(t);
		expect((await ask(b, "stranger@else.test")).body).toEqual({ status: true });
		expect(t.sent).toHaveLength(0);
		await inviteKey(t, "rui@acme.test");
		t.sent.length = 0;
		await ask(b, "rui@acme.test");
		await b.send("GET", `/api/auth/magic-link/verify?token=${linkIn(t.sent[0]!.text).searchParams.get("link")}`);
		expect(await b.who()).toBe("rui@acme.test");
	});

	it("can't be sent when the workspace has no email, or sent on to another site", async () => {
		const t = await open({ from: null });
		expect((await ask(browser(t), "owner@acme.test")).body.code).toBe("EMAIL_NOT_CONFIGURED");
		expect((await ask(browser(await open()), "owner@acme.test", "https://evil.test/")).status).toBe(403);
	});
});

describe("accounts from elsewhere", () => {
	const hub = github({ clientId: "id", clientSecret: "secret" })!;
	/** GitHub, saying who is signed in there. */
	const account = (email: string, { id = 1, verified = true } = {}) =>
		vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
			const url = String(input instanceof Request ? input.url : input);
			if (url.includes("access_token")) return Response.json({ access_token: "gh_secret", token_type: "bearer", scope: "user:email" });
			if (url.endsWith("/user/emails")) return Response.json([{ email, primary: true, verified }]);
			return Response.json({ id, login: "gh", name: "Git Hub", email });
		});
	const trip = async (b: Browser, path: "sign-in/social" | "link-social") => {
		const page = path === "link-social" ? "/account" : "/login";
		const { url } = (await b.send("POST", `/api/auth/${path}`, { provider: "github", callbackURL: path === "link-social" ? "/account" : "/", errorCallbackURL: page })).body;
		const state = new URL(url).searchParams.get("state")!;
		return (await b.send("GET", `/api/auth/callback/github?code=c&state=${state}`)).location ?? "";
	};

	it("let in the person with that verified address, and keep none of the provider's tokens", async () => {
		const t = await open({ providers: [hub] });
		account("owner@acme.test");
		const b = browser(t);
		expect(await trip(b, "sign-in/social")).not.toContain("error");
		expect(await b.who()).toBe("owner@acme.test");
		expect(t.database.sqlite.prepare("SELECT accessToken, refreshToken, idToken FROM account").all()).toEqual([{ accessToken: null, refreshToken: null, idToken: null }]);
	});

	it("make nobody: strangers and unverified addresses are refused, even when the person is known", async () => {
		const t = await open({ providers: [hub] });
		account("stranger@else.test");
		expect(await trip(browser(t), "sign-in/social")).toContain("/login?error=NO_ACCOUNT");
		account("owner@acme.test", { verified: false });
		expect(await trip(browser(t), "sign-in/social")).toContain("error=EMAIL_NOT_VERIFIED");
		await browser(t).enter(t.token);
		const b = browser(t);
		expect(await trip(b, "sign-in/social")).toContain("error=EMAIL_NOT_VERIFIED");
		expect(await b.who()).toBeUndefined();
	});

	it("with any address can be linked from the account page, by one person", async () => {
		const t = await open({ providers: [hub] });
		const b = browser(t);
		await b.enter(t.token);
		account("someone@home.test", { verified: false });
		expect(await trip(b, "link-social")).not.toContain("error");
		const other = browser(t);
		expect(await trip(other, "sign-in/social")).not.toContain("error");
		expect(await other.who()).toBe("owner@acme.test");
		const ana = browser(t);
		await ana.enter(await inviteKey(t, "ana@acme.test"));
		expect(await trip(ana, "link-social")).toContain("error=");
		const [linked] = (await b.send("GET", "/api/auth/list-accounts")).body;
		expect((await b.send("POST", "/api/auth/unlink-account", { accountId: linked.id })).status).toBe(200);
		expect(await trip(browser(t), "sign-in/social")).toContain("error=EMAIL_NOT_VERIFIED");
	});

	it("only count in the browser that left", async () => {
		const t = await open({ providers: [hub] });
		account("owner@acme.test");
		const { url } = (await browser(t).send("POST", "/api/auth/sign-in/social", { provider: "github", callbackURL: "/", errorCallbackURL: "/login" })).body;
		const thief = browser(t);
		const back = await thief.send("GET", `/api/auth/callback/github?code=c&state=${new URL(url).searchParams.get("state")}`);
		expect(back.location).toContain("error=");
		expect(await thief.who()).toBeUndefined();
	});

	it("from Microsoft prove an address only when Microsoft, or our own directory, does", () => {
		const claims = { email: "ana@acme.test", preferred_username: "ana@acme.test", iss: "ours" };
		expect(microsoftAddress(claims, false).emailVerified).toBe(false);
		expect(microsoftAddress({ ...claims, xms_edov: true }, false).emailVerified).toBe(true);
		expect(microsoftAddress(claims, true).emailVerified).toBe(true);
		expect(microsoftAddress({ ...claims, idp: "elsewhere" }, true).emailVerified).toBe(false);
		expect(microsoftAddress({ ...claims, preferred_username: "ana@evil.test" }, true).emailVerified).toBe(false);
		expect(() => microsoft({ clientId: "a", clientSecret: "b", tenant: "acme" })).toThrow(/directory id/);
		expect(microsoft({ clientId: "a" })).toBeNull();
	});
});

describe("setting up", () => {
	const input = { name: "MEO", email: "you@meo.test", ownerName: "You", template: "billing" };
	const fresh = async () => {
		const t = await createWorkspace({ provisioned: false });
		return { t, post: (path: string, body: unknown) => t.api("POST", path, body, null) };
	};

	it("happens once and gives the first admin a key", async () => {
		const { t, post } = await fresh();
		expect((await t.api("GET", "/sign-in", undefined, null)).body.error.code).toBe("NOT_SET_UP");
		expect((await t.api("GET", "/setup", undefined, null)).body.data).toMatchObject({ done: false, templates: [{ id: "essentials" }, { id: "billing" }] });
		const { key } = (await post("/setup", input)).body.data;
		expect(await t.rt.people.redeem(key)).toMatchObject({ email: "you@meo.test", name: "You" });
		await expect(t.rt.people.redeem(key)).rejects.toMatchObject({ code: "INVALID_LINK" });
		expect((await post("/setup", input)).body.error.code).toBe("ALREADY_SET_UP");
		expect((await t.api("GET", "/setup", undefined, null)).body.data).toEqual({ done: true, access: false, email: null, templates: [] });
	});
});
