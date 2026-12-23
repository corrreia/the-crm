import { createRemoteJWKSet, errors, jwtVerify } from "jose";
import type { Door } from "../auth/people.js";
import { CrmError } from "../db/driver.js";
import type { Session, SignIn } from "./index.js";

/** Where Cloudflare Access puts its proof of who somebody is, on every request it lets through. */
const TOKEN_HEADER = "cf-access-jwt-assertion";
/** How long an answer from the workspace is reused. It still checks the person on every request. */
const REMEMBER_MS = 5 * 60_000;
const MAX_REMEMBERED = 1_000;

export interface AccessOptions {
	/** The team's domain, such as `acme.cloudflareaccess.com`. */
	team: string;
	/** The AUD tag of the Access application in front of the CRM. */
	audience: string;
	door: Door;
}

/**
 * Cloudflare Access in front of the whole CRM, instead of Better Auth: it
 * keeps the sessions, and its signed token names the person on each request.
 * The signature is checked here because a request can reach the Worker
 * around Access, on an address or path it doesn't cover. (`ctx.access` would
 * do it for us, but Workers with static assets don't get it.)
 */
export function createAccessSignIn({ team, audience, door }: AccessOptions): SignIn {
	const issuer = new URL(team.includes("://") ? team : `https://${team}`).origin;
	const keys = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer));
	const remembered = new Map<string, { userId: string; email: string; until: number }>();

	/** The address in a valid token. A service token's has none: it is not a person. */
	const proven = async (token: string): Promise<{ email: string | null; expires: number } | null> => {
		try {
			const { payload } = await jwtVerify(token, keys, { issuer, audience, algorithms: ["RS256"], requiredClaims: ["exp"] });
			return { email: typeof payload.email === "string" && payload.email ? payload.email : null, expires: payload.exp! * 1000 };
		} catch (error) {
			// Not reaching Access's keys says nothing about the person.
			if (!(error instanceof errors.JOSEError) || error instanceof errors.JWKSTimeout) throw error;
			console.warn(`Refused a Cloudflare Access token: ${error.message}`);
			return null;
		}
	};

	return {
		async handle() {
			return Response.json({ code: "SIGN_IN_WITH_ACCESS", message: "People sign in to this workspace through Cloudflare Access" }, { status: 404, headers: { "cache-control": "no-store" } });
		},
		async session(request, { fresh = false } = {}): Promise<Session> {
			const nobody = { userId: null, cookies: [] };
			const token = request.headers.get(TOKEN_HEADER);
			if (!token) return { ...nobody, refused: "ACCESS_REQUIRED" };
			const known = remembered.get(token);
			if (known && !fresh && known.until > Date.now()) return { userId: known.userId, email: known.email, cookies: [] };
			remembered.delete(token);

			const proof = await proven(token);
			if (!proof?.email) return { ...nobody, refused: "ACCESS_REQUIRED" };
			const { email, expires } = proof;
			try {
				const { id } = await door.admit(email);
				await door.enter(id);
				if (remembered.size >= MAX_REMEMBERED) remembered.clear();
				remembered.set(token, { userId: id, email, until: Math.min(expires, Date.now() + REMEMBER_MS) });
				return { userId: id, email, cookies: [] };
			} catch (error) {
				if (!(error instanceof CrmError)) throw error;
				return { ...nobody, email, refused: error.code };
			}
		},
	};
}
