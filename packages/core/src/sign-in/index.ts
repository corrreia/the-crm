import { passkey } from "@better-auth/passkey";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { APIError, createAuthEndpoint, formCsrfMiddleware, getOAuthState } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { genericOAuth } from "better-auth/plugins/generic-oauth";
import { magicLink } from "better-auth/plugins/magic-link";
import { z } from "zod";
import type { Door } from "../auth/people.js";
import { CrmError } from "../db/driver.js";
import { type AuthDatabase, migrateAuth } from "./database.js";
import type { SignInProvider } from "./providers.js";

export { AUTH_MIGRATIONS, endSessions, migrateAuth, type AuthDatabase, type AuthStatement } from "./database.js";
export { createAccessSignIn, type AccessOptions } from "./access.js";
export { github, google, microsoft, oidc, type SignInProvider } from "./providers.js";
export type { Door, Person } from "../auth/people.js";

export const AUTH_PATH = "/api/auth";
const LINK_TTL_SECONDS = 15 * 60;
const SESSION_DAYS = 30;
const DAY_SECONDS = 24 * 3600;
/** One per address the app is opened at, which is one or two; the cap is for made-up Host headers. */
const MAX_ORIGINS = 20;

export interface SignInOptions {
	database: AuthDatabase;
	/** At least 32 characters. Signs cookies: whoever has it can be anyone. */
	secret: string;
	door: Door;
	providers?: SignInProvider[];
	/** Keeps work going after the answer, as Workers' `waitUntil` does. */
	background?: (work: Promise<unknown>) => void;
}

/** A refusal from the workspace, in the form Better Auth passes on. */
async function asked<T>(answer: Promise<T>): Promise<T> {
	try {
		return await answer;
	} catch (error) {
		if (!(error instanceof CrmError)) throw error;
		const status = error.status === 401 ? "UNAUTHORIZED" : error.status === 403 ? "FORBIDDEN" : "BAD_REQUEST";
		throw new APIError(status, { code: error.code, message: error.message });
	}
}

/** Sign in with a key: an invite, a link an admin handed over, or a token with the admin scope. */
const keys = (door: Door) => ({
	id: "crm-keys",
	endpoints: {
		enterWithKey: createAuthEndpoint(
			"/enter",
			{ method: "POST", body: z.object({ key: z.string().min(1).max(500), name: z.string().max(200).optional() }), use: [formCsrfMiddleware], requireHeaders: true },
			async (ctx) => {
				const person = await asked(door.redeem(ctx.body.key.trim(), ctx.body.name));
				const { internalAdapter } = ctx.context;
				const known = await internalAdapter.findUserById(person.id);
				const user = known ?? (await internalAdapter.createUser({ ...person, emailVerified: true }, { method: "crm-key" }));
				const session = await internalAdapter.createSession(user.id);
				await setSessionCookie(ctx, { session, user });
				return ctx.json({ ok: true });
			},
		),
	},
	rateLimit: [{ pathMatcher: (path: string) => path === "/enter", window: 60, max: 20 }],
});

/** The tokens a provider hands over are for reading who somebody is, once. Nothing here uses them again. */
const withoutTokens = <T extends object>(account: T) => ({ data: { ...account, accessToken: null, refreshToken: null, idToken: null } });

export function authOptions({ database, secret, door, providers = [], background }: SignInOptions, origin: string): BetterAuthOptions {
	const { hostname, protocol } = new URL(origin);
	const oauth = providers.flatMap((p) => (p.oauth ? [p.oauth] : []));
	return {
		appName: "the-crm",
		baseURL: origin,
		basePath: AUTH_PATH,
		secret,
		database: database as never,
		telemetry: { enabled: false },
		// People are managed in the workspace; here they only prove who they are.
		disabledPaths: ["/update-user", "/change-email", "/delete-user", "/set-password", "/change-password"],
		socialProviders: Object.assign({}, ...providers.map((p) => p.social)),
		session: {
			expiresIn: SESSION_DAYS * DAY_SECONDS,
			updateAge: DAY_SECONDS,
			// Adding a passkey or unlinking an account would otherwise need a sign-in from today.
			freshAge: 0,
			// Saves a read per request. The workspace still checks the person on each one.
			cookieCache: { enabled: true, maxAge: 5 * 60 },
		},
		account: {
			updateAccountOnSignIn: false,
			accountLinking: {
				// `validateUserInfo` below decides instead: it can tell somebody linking an account from their own page.
				trustedProviders: providers.map((p) => p.id),
				allowDifferentEmails: true,
				allowUnlinkingAll: true,
			},
		},
		user: {
			async validateUserInfo({ user, source }) {
				// The address is what lets somebody in, so the provider has to vouch for it, unless they are already in and linking it.
				if (source.method !== "oauth" || source.action === "sign-in" || user.emailVerified) return;
				if (source.action === "link-account" && (await getOAuthState())?.link) return;
				return { error: "EMAIL_NOT_VERIFIED", errorDescription: "The provider can't vouch for that email" };
			},
		},
		databaseHooks: {
			user: { create: { before: async ({ email }) => ({ data: { ...(await asked(door.admit(email))), emailVerified: true } }) } },
			session: { create: { before: async ({ userId }) => void (await asked(door.enter(userId))) } },
			account: { create: { before: async (account) => withoutTokens(account) }, update: { before: async (account) => withoutTokens(account) } },
		},
		rateLimit: { enabled: true, window: 60, max: 100, storage: "database" },
		advanced: {
			cookiePrefix: "crm",
			// Said out loud because Better Auth turns them off by itself under a test runner.
			disableOriginCheck: false,
			disableCSRFCheck: false,
			useSecureCookies: protocol === "https:",
			// Cloudflare sets it on every request, over whatever the client sent.
			ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
			...(background && { backgroundTasks: { handler: background } }),
		},
		plugins: [
			keys(door),
			passkey({ rpID: hostname, rpName: "the-crm", origin, authenticatorSelection: { residentKey: "required", userVerification: "required" } }),
			magicLink({
				expiresIn: LINK_TTL_SECONDS,
				storeToken: "hashed",
				async sendMagicLink({ email, token, url }) {
					if (!(await door.canEmail())) throw new APIError("CONFLICT", { code: "EMAIL_NOT_CONFIGURED", message: "This workspace can't send email yet. Ask an admin for a sign-in link." });
					// To the app, which asks for a click: mail scanners open every link, and this one works once.
					const link = new URL("/login", origin);
					link.searchParams.set("link", token);
					const target = new URL(url).searchParams.get("callbackURL");
					if (target && target !== "/") link.searchParams.set("redirect", target);
					// Behind the answer, so how long it takes says nothing about whose address it is.
					const sending = door.emailLink(email, link.toString());
					if (background) background(sending);
					else await sending;
				},
			}),
			...(oauth.length ? [genericOAuth({ config: oauth })] : []),
		],
	};
}

export interface Session {
	userId: string | null;
	/** To set on the answer, when they were renewed. */
	cookies: string[];
	/** The address Cloudflare Access proved, whether or not it is anybody's here. */
	email?: string;
	/** Why Cloudflare Access's word wasn't enough: the code of the refusal. */
	refused?: string;
}

export interface SignIn {
	/** Serve /api/auth. */
	handle(request: Request): Promise<Response>;
	/** Who is making a request. `fresh` asks the workspace again instead of trusting a recent answer. */
	session(request: Request, options?: { fresh?: boolean }): Promise<Session>;
}

/** Better Auth, set up for one workspace. Who gets in is the `door`'s to say. */
export function createSignIn(options: SignInOptions): SignIn {
	if (options.secret.length < 32) throw new Error("AUTH_SECRET must have at least 32 characters");
	const make = (origin: string) => betterAuth(authOptions(options, origin));
	const byOrigin = new Map<string, ReturnType<typeof make>>();
	let migrated: Promise<void> | null = null;

	const auth = async (request: Request) => {
		// Tried again on the next request if the database was away.
		migrated ??= migrateAuth(options.database).catch((error) => {
			migrated = null;
			throw error;
		});
		await migrated;
		const { origin } = new URL(request.url);
		let instance = byOrigin.get(origin);
		if (!instance) {
			if (byOrigin.size >= MAX_ORIGINS) byOrigin.clear();
			byOrigin.set(origin, (instance = make(origin)));
		}
		return instance;
	};

	return {
		async handle(request) {
			const response = await (await auth(request)).handler(request);
			if (request.method !== "GET" || response.status < 400) return response;
			// The browser itself is here, back from a provider or from an emailed link, and must land on a page.
			const { pathname } = new URL(request.url);
			if (!/^\/api\/auth\/(callback\/|magic-link\/verify$)/.test(pathname)) return response;
			const body = (await response.json().catch(() => null)) as { code?: unknown } | null;
			return new Response(null, { status: 302, headers: { location: `/login?error=${encodeURIComponent(typeof body?.code === "string" ? body.code : "SIGN_IN_FAILED")}`, "cache-control": "no-store" } });
		},
		async session(request) {
			if (!request.headers.get("cookie")?.includes("crm.session_token=")) return { userId: null, cookies: [] };
			const { headers, response } = await (await auth(request)).api.getSession({ headers: request.headers, returnHeaders: true });
			return { userId: response?.user.id ?? null, cookies: headers.getSetCookie() };
		},
	};
}
