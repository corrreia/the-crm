import { DurableObject, WorkerEntrypoint, waitUntil, exports as workerExports } from "cloudflare:workers";
import {
	API_BASE,
	CrmError,
	CustomerRuntime,
	EMAIL_HEADER,
	errorResponse,
	handleRequest,
	WELL_KNOWN,
	USER_HEADER,
	WorkspaceRuntime,
	type CatalogEntry,
	type CustomerRequest,
	type CustomerResponse,
	type EmailTransport,
	type FileStore,
	type IndexOp,
	type WorkspaceTemplate,
} from "@the-crm/core";
import { AUTH_PATH, createAccessSignIn, createSignIn, type Door, endSessions, type Person, type Session, type SignIn, type SignInProvider } from "@the-crm/core/sign-in";
import { durableObjectDriver } from "./do-driver.js";
import { WorkerLoaderCode } from "./sandbox/code.js";
import { WorkerLoaderSandbox, type BridgeProps, type WorkerLoaderLimits } from "./sandbox/runner.js";

export { durableObjectDriver } from "./do-driver.js";
export { WorkerLoaderSandbox } from "./sandbox/runner.js";

export interface CrmEnv {
	/** Worker Loader binding. Without it, only native plugins run, and assistants get every tool separately instead of code. */
	LOADER?: unknown;
	/** People's sessions, passkeys and linked accounts. */
	AUTH_DB: D1Database;
	/** Signs the cookies of signed-in people: 32 random characters or more. Changing it signs everyone out. */
	AUTH_SECRET: string;
	/** Cloudflare Access signs people in, when both are set: the team's domain, such as `acme.cloudflareaccess.com`… */
	ACCESS_TEAM_DOMAIN?: string;
	/** …and the AUD tag of the Access application in front of the CRM. */
	ACCESS_AUD?: string;
	/** Encrypts plugins' secret settings; see SecretBox. Without it, secrets can't be saved. */
	ENCRYPTION_KEY?: string;
	/** Cloudflare Email Sending. */
	EMAIL?: SendEmail;
	/** What email is from until an admin adds an address; on a domain set up for Email Sending. */
	EMAIL_FROM?: string;
	/** Keeps the files people attach to entries. Without it, files can't be uploaded. */
	FILES?: R2Bucket;
	/** Static assets: the app, built. */
	ASSETS?: Fetcher;
}

export interface CrmConfig<Env extends CrmEnv = CrmEnv> {
	/** Accounts from elsewhere people can sign in with; one without credentials comes back null and is left out. */
	signIn?: (env: Env) => Array<SignInProvider | null>;
	/** Plugins this deployment offers. */
	catalog?: CatalogEntry[];
	/** What the workspace can start from. Defaults to the core's templates. */
	templates?: WorkspaceTemplate[];
	/** Per-invocation limits for sandboxed plugins. */
	sandboxLimits?: WorkerLoaderLimits;
}

type Failure = { ok: false; error: { code: string; message: string; status: number } };
type Answer<T> = { ok: true; value: T } | Failure;

interface WorkspaceRpc {
	door(question: keyof Door, args: unknown[]): Promise<Answer<unknown>>;
	isSetUp(): Promise<boolean>;
	bridge(pluginId: string, invocationId: string, path: string, args: unknown[]): Promise<unknown>;
	applyIndexOps(ops: IndexOp[]): Promise<void>;
	fetch(request: Request): Promise<Response>;
}

interface CustomerRpc {
	exec(request: CustomerRequest): Promise<CustomerResponse>;
}

const LOGIN_PATH = "/login";
const SETUP_PATH = "/setup";
/** How long a customer's object waits before resending directory updates nobody confirmed. */
const INDEX_RETRY_MS = 30_000;

function namespace(name: "WorkspaceDO" | "CustomerDO"): DurableObjectNamespace {
	const ns = (workerExports as unknown as Record<string, DurableObjectNamespace | undefined>)[name];
	if (!ns) throw new Error(`The Worker must export ${name} and declare it in its config's exports`);
	return ns;
}

/** The directory. A deployment is one business, so there is one. */
function workspaceStub(): WorkspaceRpc {
	const ns = namespace("WorkspaceDO");
	return ns.get(ns.idFromName("workspace")) as unknown as WorkspaceRpc;
}

/** One Durable Object per customer. */
function customerStub(customerId: string): CustomerRpc {
	const ns = namespace("CustomerDO");
	return ns.get(ns.idFromName(customerId)) as unknown as CustomerRpc;
}

function failure(error: unknown): Failure {
	if (error instanceof CrmError) return { ok: false, error: { code: error.code, message: error.message, status: error.status } };
	throw error;
}

/** The workspace's side of signing in, reached from the edge. A CrmError's class does not survive RPC, so it is made again here. */
const door: Door = (() => {
	const ask = async <T>(question: keyof Door, ...args: unknown[]): Promise<T> => {
		const answer = await workspaceStub().door(question, args);
		if (!answer.ok) throw new CrmError(answer.error.code, answer.error.message, answer.error.status);
		return answer.value as T;
	};
	return {
		admit: (email) => ask<Person>("admit", email),
		enter: (userId) => ask<void>("enter", userId),
		redeem: (key, name) => ask<Person>("redeem", key, name),
		canEmail: () => ask<boolean>("canEmail"),
		emailLink: (email, url) => ask<void>("emailLink", email, url),
	};
})();

/** Half a configuration stops everything: falling back to another way in would open a door somebody meant to close. */
function accessOf(env: CrmEnv): { team: string; audience: string } | null {
	const team = env.ACCESS_TEAM_DOMAIN?.trim();
	const audience = env.ACCESS_AUD?.trim();
	if (!team !== !audience) throw new Error("Set both ACCESS_TEAM_DOMAIN and ACCESS_AUD, or neither");
	return team && audience ? { team, audience } : null;
}

/** Email through the Worker's `send_email` binding. Cloudflare only takes senders on domains the account has set up. */
function cloudflareEmail(env: CrmEnv): EmailTransport | null {
	const binding = env.EMAIL;
	if (!binding) return null;
	return {
		id: "cloudflare",
		label: "Cloudflare Email",
		from: env.EMAIL_FROM?.trim().toLowerCase() || null,
		async send({ from, ...message }) {
			await binding.send({ ...message, from: from.name ? from : from.email });
		},
	};
}

function r2Files(bucket: R2Bucket | undefined): FileStore | null {
	if (!bucket) return null;
	return {
		async put(id, body, size) {
			// R2 takes a stream only when it knows the length; one that turns out shorter or longer fails.
			await bucket.put(id, body.pipeThrough(new FixedLengthStream(size)));
		},
		async get(id) {
			return (await bucket.get(id))?.body ?? null;
		},
		delete: (ids) => bucket.delete(ids),
	};
}

export function createCrm<Env extends CrmEnv = CrmEnv>(config: CrmConfig<Env> = {}) {
	const catalog = config.catalog ?? [];

	const providersOf = (env: CrmEnv) => (config.signIn?.(env as Env) ?? []).filter((p) => p !== null);

	/**
	 * The directory: schema, people, plugins, and the index its lists and
	 * search read. Each customer's data lives in a CustomerDO.
	 */
	class WorkspaceDO extends DurableObject<CrmEnv> {
		private runtime: WorkspaceRuntime | null = null;
		private scheduledAlarm: number | null = null;

		constructor(ctx: DurableObjectState, env: CrmEnv) {
			super(ctx, env);
			void ctx.blockConcurrencyWhile(async () => {
				this.scheduledAlarm = await ctx.storage.getAlarm();
			});
		}

		private rt(): WorkspaceRuntime {
			this.runtime ??= new WorkspaceRuntime({
				db: durableObjectDriver(this.ctx.storage),
				customers: (customerId: string) => ({ exec: (request: CustomerRequest) => customerStub(customerId).exec(request) }),
				catalog,
				templates: config.templates,
				sandbox: WorkerLoaderSandbox.fromEnv(
					this.env,
					(props: BridgeProps) => (workerExports as unknown as { PluginBridge: (o: { props: BridgeProps }) => unknown }).PluginBridge({ props }),
					config.sandboxLimits,
				),
				codeRunner: WorkerLoaderCode.fromEnv(this.env),
				encryptionKey: this.env.ENCRYPTION_KEY,
				email: cloudflareEmail(this.env),
				files: r2Files(this.env.FILES),
				providers: providersOf(this.env).map(({ id, label }) => ({ id, label })),
				access: accessOf(this.env) !== null,
				endSessions: (userId: string) => endSessions(this.env.AUTH_DB, userId),
				fetch: (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init),
				onWake: (at: number) => this.wake(at),
			});
			return this.runtime;
		}

		private wake(at: number): void {
			if (this.scheduledAlarm !== null && this.scheduledAlarm <= at) return;
			this.scheduledAlarm = at;
			void this.ctx.storage.setAlarm(at);
		}

		/** Errors come back as data: a CrmError's class does not survive RPC. */
		async door<K extends keyof Door>(question: K, args: Parameters<Door[K]>): Promise<Answer<Awaited<ReturnType<Door[K]>>>> {
			try {
				const people = this.rt().people as unknown as Record<K, (...a: Parameters<Door[K]>) => ReturnType<Door[K]>>;
				return { ok: true, value: await people[question](...args) };
			} catch (error) {
				return failure(error);
			}
		}

		async isSetUp(): Promise<boolean> {
			return this.rt().isProvisioned();
		}

		async bridge(pluginId: string, invocationId: string, path: string, args: unknown[]): Promise<unknown> {
			return this.rt().plugins.bridgeCall(pluginId, invocationId, path, args);
		}

		/** Directory updates a customer's object resends after a lost confirmation. */
		async applyIndexOps(ops: IndexOp[]): Promise<void> {
			this.rt().applyIndexOps(ops);
		}

		override async fetch(request: Request): Promise<Response> {
			return handleRequest(this.rt(), request);
		}

		override async alarm(): Promise<void> {
			this.scheduledAlarm = null;
			const next = await this.rt().tick();
			if (next !== null) this.wake(Math.max(next, Date.now() + 1_000));
		}
	}

	/**
	 * One customer: its entry and everything that belongs to it. Only the
	 * directory calls it, with ids the directory issued or found in
	 * its index, so no request from outside creates one.
	 */
	class CustomerDO extends DurableObject<CrmEnv> {
		private runtime: CustomerRuntime | null = null;

		private rt(): CustomerRuntime {
			this.runtime ??= new CustomerRuntime(durableObjectDriver(this.ctx.storage));
			return this.runtime;
		}

		async exec(request: CustomerRequest): Promise<CustomerResponse> {
			const response = this.rt().exec(request);
			// The directory applies these from the response; if it never does, the alarm resends them.
			if ("ops" in response && response.ops.length && (await this.ctx.storage.getAlarm()) === null) {
				await this.ctx.storage.setAlarm(Date.now() + INDEX_RETRY_MS);
			}
			return response;
		}

		override async alarm(): Promise<void> {
			const rt = this.rt();
			if (!rt.hasPendingOps()) return;
			const { seq, ops } = rt.pendingOps();
			await workspaceStub().applyIndexOps(ops);
			rt.confirmOps(seq);
			if (rt.hasPendingOps()) await this.ctx.storage.setAlarm(Date.now() + 1_000);
			else if (rt.isPurged()) {
				// The directory has forgotten this customer; free its storage entirely.
				this.runtime = null;
				await this.ctx.storage.deleteAll();
			}
		}
	}

	/**
	 * What a sandboxed plugin's BRIDGE binding points at. Its props are set
	 * by the host when the isolate is created; the plugin cannot change
	 * which plugin it speaks for.
	 */
	class PluginBridge extends WorkerEntrypoint<CrmEnv, BridgeProps> {
		async call(invocationId: string, path: string, args: unknown[]): Promise<unknown> {
			return workspaceStub().bridge(this.ctx.props.pluginId, invocationId, path, args);
		}
	}

	let signIn: SignIn | null = null;
	const signInFor = (env: CrmEnv): SignIn => {
		if (signIn) return signIn;
		const access = accessOf(env);
		return (signIn = access ? createAccessSignIn({ ...access, door }) : createSignIn({ database: env.AUTH_DB, secret: env.AUTH_SECRET ?? "", door, providers: providersOf(env), background: waitUntil }));
	};
	/** Once true, it stays so. */
	let setUp = false;

	/** The API, with who is asking worked out from their cookies, or from Cloudflare Access. */
	async function api(request: Request, env: CrmEnv): Promise<Response> {
		const forwarded = new Request(request);
		// Only this Worker may say who somebody is.
		forwarded.headers.delete(USER_HEADER);
		forwarded.headers.delete(EMAIL_HEADER);
		// A token speaks for itself.
		const { userId, email, cookies }: Session = request.headers.has("authorization") ? { userId: null, cookies: [] } : await signInFor(env).session(request);
		if (userId) forwarded.headers.set(USER_HEADER, userId);
		if (email) forwarded.headers.set(EMAIL_HEADER, email);
		const response = await workspaceStub().fetch(forwarded);
		if (!cookies.length) return response;
		const renewed = new Response(response.body, response);
		for (const cookie of cookies) renewed.headers.append("set-cookie", cookie);
		return renewed;
	}

	/** Behind Cloudflare Access the sign-in page only has to say why somebody can't come in. Null to show it. */
	async function accessLogin(request: Request, env: CrmEnv, url: URL): Promise<Response | null> {
		const { userId, refused } = await signInFor(env).session(request, { fresh: true });
		if (userId) {
			const target = URL.parse(url.searchParams.get("redirect") ?? "/", url.origin);
			return Response.redirect(target?.origin === url.origin && target.pathname !== LOGIN_PATH ? target.href : `${url.origin}/`, 302);
		}
		if (!refused || url.searchParams.get("error") === refused) return null;
		const page = new URL(url);
		page.searchParams.set("error", refused);
		return Response.redirect(page.href, 302);
	}

	/** One page for every route, behind a sign-in. The app draws the setup and sign-in pages too. */
	async function app(request: Request, env: CrmEnv, url: URL): Promise<Response> {
		setUp ||= await workspaceStub().isSetUp();
		if (!setUp && url.pathname !== SETUP_PATH) return Response.redirect(`${url.origin}${SETUP_PATH}`, 302);
		if (setUp && url.pathname === SETUP_PATH) return Response.redirect(`${url.origin}/`, 302);
		if (setUp && url.pathname === LOGIN_PATH && accessOf(env)) {
			const answer = await accessLogin(request, env, url);
			if (answer) return answer;
		}
		const cookies: string[] = [];
		if (setUp && url.pathname !== LOGIN_PATH) {
			const session = await signInFor(env).session(request);
			if (!session.userId) {
				const target = url.pathname === "/" ? "" : `?redirect=${encodeURIComponent(url.pathname + url.search)}`;
				return Response.redirect(`${url.origin}${LOGIN_PATH}${target}`, 302);
			}
			cookies.push(...session.cookies);
		}
		if (!env.ASSETS) return errorResponse("NOT_FOUND", "The app is not built", 404);
		const page = await env.ASSETS.fetch(new Request(new URL("/", url), request));
		const response = new Response(page.body, page);
		for (const cookie of cookies) response.headers.append("set-cookie", cookie);
		// No site may show the app inside its own page, where a click could be steered onto a button such as Approve.
		response.headers.set("content-security-policy", "frame-ancestors 'none'");
		response.headers.set("x-frame-options", "DENY");
		return response;
	}

	const worker = {
		async fetch(request: Request, env: CrmEnv): Promise<Response> {
			const url = new URL(request.url);
			const under = (path: string) => url.pathname === path || url.pathname.startsWith(`${path}/`);
			if (under(AUTH_PATH)) return signInFor(env).handle(request);
			if (under(API_BASE) || url.pathname.startsWith(WELL_KNOWN)) return api(request, env);
			if (url.pathname.startsWith("/assets/")) return env.ASSETS ? env.ASSETS.fetch(request) : errorResponse("NOT_FOUND", "Not found", 404);
			return app(request, env, url);
		},
	} satisfies ExportedHandler<CrmEnv>;

	return { WorkspaceDO, CustomerDO, PluginBridge, worker };
}
