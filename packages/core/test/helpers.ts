import { handleRequest, USER_HEADER } from "../src/api/router.js";
import { validateManifest } from "../src/plugins/define.js";
import type { CatalogEntry } from "../src/plugins/types.js";
import { TEMPLATES, type WorkspaceTemplate } from "../src/schema/defaults.js";
import { WorkspaceRuntime, type LogEntry, type WorkspaceOptions } from "../src/workspace/runtime.js";
import { localCustomers, localFiles, localSandboxRunner, nodeSqliteDriver } from "../src/testing/node-sqlite.js";

type Envelope<T> = { success: boolean; data: T; error: { code: string; message: string; details?: any } };

export interface TestWorkspace {
	rt: WorkspaceRuntime;
	customers: ReturnType<typeof localCustomers>;
	files: ReturnType<typeof localFiles>;
	token: string;
	logs: LogEntry[];
	clock: { now: number };
	api: <T = any>(method: string, path: string, body?: unknown, token?: string | null) => Promise<{ status: number; body: Envelope<T> }>;
	raw: (method: string, path: string, init?: RequestInit) => Promise<Response>;
	/** What the edge adds to a request from somebody signed in to the app. */
	session: (email?: string) => Record<string, string>;
}

export const ORIGIN = "https://crm.acme.test";

export async function createWorkspace(
	opts: { catalog?: CatalogEntry[]; sandbox?: boolean; fetch?: typeof fetch; template?: string; templates?: WorkspaceTemplate[]; encryptionKey?: string; provisioned?: boolean } & Pick<WorkspaceOptions, "codeRunner" | "email" | "providers" | "endSessions" | "access"> = {},
): Promise<TestWorkspace> {
	const logs: LogEntry[] = [];
	const clock = { now: Date.parse("2026-06-01T10:00:00Z") };
	const customers = localCustomers();
	const files = localFiles();
	let rt!: WorkspaceRuntime;
	rt = new WorkspaceRuntime({
		db: nodeSqliteDriver(),
		customers: customers.client,
		catalog: opts.catalog ?? [],
		templates: opts.templates,
		sandbox: opts.sandbox === false ? null : localSandboxRunner(() => rt.plugins),
		codeRunner: opts.codeRunner,
		encryptionKey: opts.encryptionKey ?? `crm_enc_v1_${"A".repeat(43)}`,
		email: opts.email,
		files,
		providers: opts.providers,
		access: opts.access,
		endSessions: opts.endSessions,
		fetch: opts.fetch ?? (async () => new Response("no network in tests", { status: 599 })),
		now: () => clock.now,
		logger: (entry) => logs.push(entry),
	});
	const provision = () => rt.provision({ name: "Acme", owner: { email: "owner@acme.test", name: "Olivia Owner" }, template: opts.template ?? "billing" });
	const token = opts.provisioned === false ? "" : (await rt.auth.createToken((await provision()).id, { name: "Owner token", scopes: ["admin"] })).token;
	const raw = (method: string, path: string, init: RequestInit = {}) => handleRequest(rt, new Request(`${ORIGIN}${path}`, { method, ...init }));
	const api = async (method: string, path: string, body?: unknown, tok: string | null = token) => {
		const headers: Record<string, string> = {};
		if (tok) headers.authorization = `Bearer ${tok}`;
		if (body !== undefined) headers["content-type"] = "application/json";
		const res = await raw(method, `/api${path}`, { headers, body: body === undefined ? undefined : JSON.stringify(body) });
		return { status: res.status, body: (await res.json()) as never };
	};
	const session = (email = "owner@acme.test") => ({ [USER_HEADER]: rt.auth.byEmail(email)!.id });
	return { rt, customers, files, token, logs, clock, api, raw, session };
}

export function bundle(manifest: Record<string, unknown>, code: string): CatalogEntry {
	return { kind: "sandboxed", manifest: validateManifest(manifest), code };
}

export async function createCustomer(t: TestWorkspace, data: Record<string, unknown>): Promise<any> {
	const res = await t.api("POST", "/entries/customers", { data });
	if (res.status !== 201) throw new Error(`createCustomer: ${res.status} ${JSON.stringify(res.body.error)}`);
	return res.body.data;
}

export async function createChild(t: TestWorkspace, collection: string, customerId: string, data: Record<string, unknown>): Promise<any> {
	const res = await t.api("POST", `/entries/${collection}`, { data, customerId });
	if (res.status !== 201) throw new Error(`createChild: ${res.status} ${JSON.stringify(res.body.error)}`);
	return res.body.data;
}
