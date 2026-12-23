import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EMAIL_HEADER } from "../src/api/router.js";
import { createAccessSignIn } from "../src/sign-in/index.js";
import { createWorkspace, ORIGIN } from "./helpers.js";

const ISSUER = "https://acme.cloudflareaccess.com";
const AUD = "the-crm";
const real = await generateKeyPair("RS256");
const forged = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(real.publicKey)), kid: "k1", alg: "RS256" };

interface Claims { email?: string; iss?: string; aud?: string; ttl?: number; key?: CryptoKey }
const token = ({ email, iss = ISSUER, aud = AUD, ttl = 3600, key = real.privateKey }: Claims) =>
	new SignJWT(email ? { email } : { common_name: "robot" })
		.setProtectedHeader({ alg: "RS256", kid: "k1" })
		.setIssuer(iss)
		.setAudience(aud)
		.setExpirationTime(Math.floor(Date.now() / 1000) + ttl)
		.sign(key);

async function open() {
	vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
		expect(String(input)).toBe(`${ISSUER}/cdn-cgi/access/certs`);
		return Response.json({ keys: [jwk] });
	});
	const t = await createWorkspace({ access: true });
	const signIn = createAccessSignIn({ team: "acme.cloudflareaccess.com", audience: AUD, door: t.rt.people });
	const visit = (jwt?: string, options?: { fresh?: boolean }) => signIn.session(new Request(ORIGIN, { headers: jwt ? { "cf-access-jwt-assertion": jwt } : {} }), options);
	return { ...t, signIn, visit };
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("Cloudflare Access", () => {
	it("names the person with the address it proved", async () => {
		const t = await open();
		const session = await t.visit(await token({ email: "Owner@acme.test" }));
		expect(session.userId).toBe(t.rt.auth.byEmail("owner@acme.test")!.id);
		expect(t.rt.auth.get(session.userId!)!.lastLogin).not.toBeNull();
	});

	it("lets an invited address in with its role, and refuses strangers until they are invited", async () => {
		const t = await open();
		const jwt = await token({ email: "rui@acme.test" });
		expect(await t.visit(jwt)).toMatchObject({ userId: null, refused: "NO_ACCOUNT" });
		await t.api("POST", "/invites", { email: "rui@acme.test", role: "viewer" });
		const { userId } = await t.visit(jwt);
		expect((await t.api("GET", "/users")).body.data.items.find((u: any) => u.id === userId)).toMatchObject({ email: "rui@acme.test", role: "viewer" });
	});

	it("believes only its own team's unexpired tokens for this application, and only about people", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const t = await open();
		const email = "owner@acme.test";
		const bad: Array<string | undefined> = [
			undefined,
			"nonsense",
			await token({ email, key: forged.privateKey }),
			await token({ email, iss: "https://evil.cloudflareaccess.com" }),
			await token({ email, aud: "another-app" }),
			await token({ email, ttl: -60 }),
			await token({}),
		];
		for (const jwt of bad) expect(await t.visit(jwt)).toEqual({ userId: null, cookies: [], refused: "ACCESS_REQUIRED" });
	});

	it("notices a disabled person when asked afresh, as the sign-in page does", async () => {
		const t = await open();
		await t.api("POST", "/invites", { email: "rui@acme.test", role: "member" });
		const jwt = await token({ email: "rui@acme.test" });
		const { userId } = await t.visit(jwt);
		await t.api("PATCH", `/users/${userId}`, { disabled: true });
		expect(t.rt.auth.session(userId!)).toBeNull();
		expect(await t.visit(jwt, { fresh: true })).toMatchObject({ userId: null, refused: "ACCOUNT_DISABLED" });
	});

	it("leaves no other way in", async () => {
		const t = await open();
		expect((await t.signIn.handle(new Request(`${ORIGIN}/api/auth/enter`, { method: "POST" }))).status).toBe(404);
		const owner = t.rt.auth.byEmail("owner@acme.test")!;
		expect((await t.api("POST", `/users/${owner.id}/sign-in-link`, {})).body.error.code).toBe("SIGN_IN_WITH_ACCESS");
		expect((await t.api("GET", "/sign-in", undefined, null)).body.data).toMatchObject({ access: true, link: false, providers: [] });
	});

	it("gives the first admin the address it proved, not the one typed", async () => {
		const t = await createWorkspace({ access: true, provisioned: false });
		const setup = (headers: Record<string, string>) =>
			t.raw("POST", "/api/setup", { headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ name: "Acme", email: "typo@acme.test", ownerName: "Olivia" }) });
		expect((await setup({})).status).toBe(403);
		const done = await setup({ [EMAIL_HEADER]: "owner@acme.test" });
		expect([done.status, ((await done.json()) as any).data]).toEqual([201, { key: null }]);
		expect(t.rt.auth.byEmail("owner@acme.test")).not.toBeNull();
		expect(t.rt.auth.byEmail("typo@acme.test")).toBeNull();
	});
});
