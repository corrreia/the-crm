import { CrmError } from "../db/driver.js";
import { isRecord } from "../util.js";
import type { SandboxMeta } from "./bridge-client.js";
import { responseToWire, type RequestInitWire } from "./http.js";
import type { EntryUi, HookName, PluginContext, PluginManifest, RouteRequest } from "./types.js";

export interface SandboxedPluginRef {
	manifest: PluginManifest;
	code: string;
	codeHash: string;
}

export interface SandboxRoutePayload {
	input: unknown;
	request: RouteRequest;
	user: { id: string; email: string; name: string | null; role: number } | null;
	ui: EntryUi | null;
}

/**
 * Runs sandboxed plugin code somewhere the host cannot be touched: on
 * Cloudflare, a Worker Loader isolate with no network and one binding back
 * to the host. Every call carries an invocation id; the plugin passes it
 * back on each bridge call, and the host only honours ids it issued for
 * that plugin and that are still running.
 */
export interface SandboxRunner {
	/** Resolves to the handler's result or an ErrorEnvelope. */
	invokeHook(plugin: SandboxedPluginRef, hook: HookName, event: unknown, invocationId: string, meta: SandboxMeta): Promise<unknown>;
	invokeRoute(plugin: SandboxedPluginRef, route: string, payload: SandboxRoutePayload, invocationId: string, meta: SandboxMeta): Promise<unknown>;
}

/** Bridge methods, as `namespace.method` or `storage.<collection>.<method>`. */
const ALLOWED: Record<string, readonly string[]> = {
	log: ["debug", "info", "warn", "error"],
	kv: ["get", "set", "delete", "list"],
	settings: ["get", "all", "set"],
	cron: ["schedule", "cancel", "list"],
	entries: ["get", "list", "search", "create", "update", "trash", "delete"],
	schema: ["list", "get"],
	users: ["list", "get"],
	http: ["fetch"],
	email: ["send", "senders"],
};
const STORAGE_METHODS = ["get", "put", "delete", "query", "count"];

/**
 * Execute one bridge call against a plugin's context. The context already
 * lacks every API the plugin has no capability for, so a missing function
 * here means "not allowed".
 */
export async function dispatchBridgeCall(ctx: PluginContext, path: string, args: unknown[]): Promise<unknown> {
	if (typeof path !== "string" || !Array.isArray(args)) throw new CrmError("BRIDGE_INVALID", "Invalid bridge call", 400);
	const parts = path.split(".");
	let fn: unknown;
	let self: unknown;
	if (parts[0] === "storage" && parts.length === 3) {
		const [, collection, method] = parts as [string, string, string];
		if (!STORAGE_METHODS.includes(method) || !Object.hasOwn(ctx.storage, collection)) {
			throw new CrmError("CAPABILITY_DENIED", `Plugin has no storage collection "${collection}"`, 403);
		}
		self = ctx.storage[collection];
		fn = (self as Record<string, unknown>)[method];
	} else if (parts.length === 2) {
		const [ns, method] = parts as [string, string];
		if (!ALLOWED[ns]?.includes(method)) throw new CrmError("BRIDGE_INVALID", `Unknown bridge method "${path}"`, 400);
		self = Object.hasOwn(ctx, ns) ? (ctx as unknown as Record<string, unknown>)[ns] : undefined;
		fn = isRecord(self) && Object.hasOwn(self, method) ? self[method] : undefined;
	}
	if (typeof fn !== "function") {
		throw new CrmError("CAPABILITY_DENIED", `"${path}" is not available to plugin ${ctx.plugin.id}`, 403);
	}
	if (path === "http.fetch") {
		const [url, initWire] = args as [string, RequestInitWire | undefined];
		const init: RequestInit | undefined = initWire
			? { method: initWire.method, headers: initWire.headers, body: initWire.body }
			: undefined;
		return responseToWire(await (fn as (u: string, i?: RequestInit) => Promise<Response>).call(self, url, init));
	}
	const result = await (fn as (...a: unknown[]) => unknown).apply(self, args);
	return result === undefined ? null : result;
}
