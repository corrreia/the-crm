/**
 * The plugin side of the sandbox bridge, as plain JavaScript source.
 *
 * It is embedded verbatim in the Worker Loader wrapper and evaluated by the
 * local test runner, so both run exactly this code. It must stay
 * self-contained ES2022 with no imports.
 *
 * `createContext(call, meta)` returns an object shaped like the native
 * PluginContext; every method forwards to `call(path, args)`, which the
 * host resolves against the capability-scoped context it built for the
 * plugin. Namespaces appear only when the capability is declared, so
 * `if (ctx.entries)` behaves the same in both modes.
 */
export const BRIDGE_CLIENT_SOURCE = String.raw`
function createContext(send, meta) {
	const call = async (path, args) => {
		const result = await send(path, args);
		const refused = result?.__crmError;
		if (refused) throw Object.assign(new Error(refused.message), { code: refused.code, status: refused.status });
		return result;
	};
	const caps = new Set(meta.capabilities);
	const fwd = (ns, names) => {
		const out = {};
		for (const name of names) out[name] = (...args) => call(ns + "." + name, args);
		return out;
	};
	const toResponse = (wire) => {
		const body = wire.bodyEncoding === "base64"
			? Uint8Array.from(atob(wire.body), (c) => c.charCodeAt(0))
			: wire.body;
		const nullBody = wire.status === 204 || wire.status === 304;
		return new Response(nullBody ? null : body, { status: wire.status, statusText: wire.statusText, headers: wire.headers });
	};
	const logFn = (level) => (message, data) => { call("log." + level, data === undefined ? [String(message)] : [String(message), data]).catch(() => {}); };
	const storage = {};
	for (const name of meta.storage) {
		storage[name] = fwd("storage." + name, ["get", "put", "delete", "query", "count"]);
	}
	const ctx = {
		plugin: meta.plugin,
		workspace: meta.workspace,
		log: { debug: logFn("debug"), info: logFn("info"), warn: logFn("warn"), error: logFn("error") },
		kv: fwd("kv", ["get", "set", "delete", "list"]),
		settings: fwd("settings", ["get", "all", "set"]),
		storage,
		cron: fwd("cron", ["schedule", "cancel", "list"]),
	};
	if (caps.has("entries:read")) {
		const names = ["get", "list", "search"];
		if (caps.has("entries:write")) names.push("create", "update", "trash");
		if (caps.has("entries:delete")) names.push("delete");
		ctx.entries = fwd("entries", names);
	}
	if (caps.has("schema:read")) ctx.schema = fwd("schema", ["list", "get"]);
	if (caps.has("users:read")) ctx.users = fwd("users", ["list", "get"]);
	if (caps.has("email:send")) ctx.email = fwd("email", ["send", "senders"]);
	if (caps.has("network:request")) {
		ctx.http = {
			async fetch(url, init) {
				let wireInit;
				if (init) {
					if (init.body != null && typeof init.body !== "string") throw new Error("Plugin requests support string bodies only");
					wireInit = {
						method: init.method,
						headers: init.headers ? [...new Headers(init.headers)] : undefined,
						body: init.body == null ? undefined : init.body,
					};
				}
				return toResponse(await call("http.fetch", [String(url), wireInit]));
			},
		};
	}
	return ctx;
}

function toPlain(value) {
	return value === undefined ? null : JSON.parse(JSON.stringify(value));
}

function errorEnvelope(error) {
	const status = typeof error?.status === "number" ? error.status : 500;
	return { __crmError: { message: String(error?.message ?? error), status, code: typeof error?.code === "string" ? error.code : "PLUGIN_ERROR" } };
}

async function runHook(plugin, name, event, call, meta) {
	const handler = plugin?.hooks?.[name];
	if (typeof handler !== "function") return null;
	try {
		return toPlain(await handler(event, createContext(call, meta)));
	} catch (error) {
		return errorEnvelope(error);
	}
}

async function runRoute(plugin, name, payload, call, meta) {
	const handler = plugin?.routes?.[name];
	if (typeof handler !== "function") return errorEnvelope({ message: "Route not found", status: 404, code: "ROUTE_NOT_FOUND" });
	try {
		const ctx = createContext(call, meta);
		return toPlain(await handler({ ...ctx, input: payload.input, request: payload.request, user: payload.user, ui: payload.ui ?? null }));
	} catch (error) {
		return errorEnvelope(error);
	}
}
`;

export interface SandboxMeta {
	plugin: { id: string; version: string };
	workspace: { name: string; currency: string; locale: string; timezone: string };
	capabilities: string[];
	storage: string[];
}

export interface ErrorEnvelope {
	__crmError: { message: string; status: number; code: string };
}

export function isErrorEnvelope(value: unknown): value is ErrorEnvelope {
	return typeof value === "object" && value !== null && "__crmError" in value;
}
