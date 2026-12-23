import { ROLE_NAMES, type Principal, type User } from "../auth/auth.js";
import { CrmError } from "../db/driver.js";
import type { WorkspaceRuntime } from "../workspace/runtime.js";
import { EMAIL_HEADER, ok, readJson } from "./http.js";

export function userView(user: User) {
	return {
		id: user.id,
		email: user.email,
		name: user.name,
		role: ROLE_NAMES[user.role] ?? "viewer",
		disabled: user.disabled,
		createdAt: user.createdAt,
		lastLoginAt: user.lastLogin,
	};
}

/** GET /api/sign-in: what the sign-in page can offer. */
export function signInView(rt: WorkspaceRuntime) {
	return { workspace: rt.workspaceName(), link: !rt.access && rt.mailer.ready(), providers: rt.providers, access: rt.access };
}

/** /api/setup: names a new deployment's workspace and makes its first admin. Whoever gets there first is that admin. */
export async function setupRoutes(rt: WorkspaceRuntime, request: Request, parts: string[]): Promise<Response | null> {
	if (parts.length > 1) return null;
	const { method } = request;
	const proven = request.headers.get(EMAIL_HEADER);
	if (method === "GET") {
		return ok({ done: rt.isProvisioned(), access: rt.access, email: rt.access ? proven : null, templates: rt.isProvisioned() ? [] : rt.templates.map(({ id, label, description }) => ({ id, label, description })) });
	}
	if (method !== "POST") return null;

	const body = await readJson(request);
	// Any other address could never come in, and nobody would be left to invite the right one.
	if (rt.access && !proven) throw new CrmError("ACCESS_REQUIRED", "Open this page through Cloudflare Access to set the workspace up", 403);
	const user = await rt.provision({
		name: String(body.name ?? ""),
		owner: { email: rt.access ? proven! : String(body.email ?? ""), name: String(body.ownerName ?? "") },
		template: typeof body.template === "string" ? body.template : undefined,
	});
	return ok({ key: rt.access ? null : await rt.people.keyFor(user.id) }, 201);
}

/** /api/account: a person's own details. Their ways to sign in are Better Auth's, under /api/auth. */
export async function accountRoutes(rt: WorkspaceRuntime, request: Request, principal: Principal, parts: string[]): Promise<Response | null> {
	if (principal.scopes !== null) throw new CrmError("FORBIDDEN", "Your account is only managed from the app", 403);
	const { user } = principal;
	if (parts.length > 1) return null;
	if (request.method === "GET") return ok({ user: userView(user), providers: rt.providers });
	if (request.method === "PATCH") return ok(userView(rt.auth.update(user.id, { name: (await readJson(request)).name }, user.id)));
	return null;
}
