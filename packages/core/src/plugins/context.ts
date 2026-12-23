import { CrmError } from "../db/driver.js";
import type { WorkspaceRuntime } from "../workspace/runtime.js";
import { nextRun, validateSchedule } from "./cron.js";
import { checkOutboundUrl } from "./http.js";
import { createKV, createSettings, createStorageCollection } from "./storage.js";
import type { Origin, PluginContext, PluginManifest, StorageCollection } from "./types.js";

export interface InvocationScope {
	/** Who the plugin is acting for; writes it makes carry this origin. */
	origin: Origin;
	/** How many plugin-triggered hops led here. Writes past the limit skip hooks. */
	depth: number;
	/** Set when the person who asked may only read: a plugin must not write for them what they could not. */
	readOnly?: boolean;
}

const MAX_REDIRECTS = 5;

/**
 * Build the context a plugin sees. Every API is present only if the
 * manifest declares its capability. Native plugins get this object directly;
 * sandboxed plugins reach the very same object through the bridge, so one
 * function decides what any plugin may do.
 */
export function buildPluginContext(rt: WorkspaceRuntime, manifest: PluginManifest, scope: InvocationScope): PluginContext {
	const caps = new Set(manifest.capabilities);
	const pluginOrigin: Origin = { source: "plugin", pluginId: manifest.id };
	const writeScope = { origin: pluginOrigin, depth: scope.depth + 1 };
	const db = rt.db;

	const log = (level: "debug" | "info" | "warn" | "error") => (message: string, data?: unknown) =>
		rt.log({ level, plugin: manifest.id, message: String(message), data });

	const storage: Record<string, StorageCollection> = {};
	for (const [name, config] of Object.entries(manifest.storage)) {
		storage[name] = createStorageCollection(db, manifest.id, name, config);
	}
	const settings = createSettings(db, manifest, rt.secrets);

	const ctx: PluginContext = {
		plugin: { id: manifest.id, version: manifest.version },
		workspace: rt.workspaceInfo(),
		log: { debug: log("debug"), info: log("info"), warn: log("warn"), error: log("error") },
		kv: createKV(db, manifest.id),
		settings: { get: settings.get, all: settings.all, set: settings.set },
		storage,
		cron: {
			async schedule(name, schedule, data = {}) {
				if (typeof name !== "string" || !/^[a-zA-Z0-9_.:-]{1,64}$/.test(name)) {
					throw new CrmError("INVALID_CRON", "Cron task names are 1–64 of [a-zA-Z0-9_.:-]");
				}
				validateSchedule(schedule);
				const next = nextRun(schedule, rt.now());
				if (next === null) throw new CrmError("INVALID_SCHEDULE", "That one-shot time has passed");
				db.run(
					`INSERT INTO _crm_cron (plugin_id, name, schedule, data, next_run_at) VALUES (?, ?, ?, ?, ?)
					 ON CONFLICT (plugin_id, name) DO UPDATE SET schedule = excluded.schedule, data = excluded.data, next_run_at = excluded.next_run_at`,
					[manifest.id, name, schedule, JSON.stringify(data), next],
				);
				rt.requestWake(next);
			},
			async cancel(name) {
				return db.run(`DELETE FROM _crm_cron WHERE plugin_id = ? AND name = ?`, [manifest.id, name]).changes > 0;
			},
			async list() {
				return db.all(`SELECT * FROM _crm_cron WHERE plugin_id = ? ORDER BY name`, [manifest.id]).map((r) => ({
					name: String(r.name),
					schedule: String(r.schedule),
					nextRunAt: new Date(Number(r.next_run_at)).toISOString(),
					lastRunAt: r.last_run_at == null ? null : new Date(Number(r.last_run_at)).toISOString(),
				}));
			},
		},
	};

	if (caps.has("entries:read")) {
		ctx.entries = {
			async get(collection, id) {
				try {
					return await rt.entries.get(collection, id);
				} catch (error) {
					if (error instanceof CrmError && error.status === 404) return null;
					throw error;
				}
			},
			async list(collection, query = {}) {
				return rt.entries.list(collection, query);
			},
			async search(query, opts = {}) {
				return rt.entries.search(query, opts).map(({ collection, id, title }) => ({ collection, id, title }));
			},
		};
		if (caps.has("entries:write")) {
			ctx.entries.create = (collection, data, opts = {}) => rt.entries.create(collection, { data, customerId: opts.customerId }, writeScope);
			ctx.entries.update = (collection, id, data) => rt.entries.update(collection, id, { data }, writeScope);
			ctx.entries.trash = async (collection, id) => {
				await rt.entries.trash(collection, id, writeScope);
				return true;
			};
		}
		if (caps.has("entries:delete")) {
			ctx.entries.delete = async (collection, id) => {
				await rt.entries.purge(collection, id, writeScope);
				return true;
			};
		}
		if (scope.readOnly) {
			const refuse = async (): Promise<never> => {
				throw new CrmError("FORBIDDEN", "This needs entries:write", 403);
			};
			for (const method of ["create", "update", "trash", "delete"] as const) if (ctx.entries[method]) ctx.entries[method] = refuse;
		}
	}

	if (caps.has("schema:read")) {
		ctx.schema = {
			async list() {
				return rt.schema.list();
			},
			async get(collection) {
				return rt.schema.get(collection);
			},
		};
	}

	if (caps.has("users:read")) {
		const view = (u: { id: string; email: string; name: string | null; role: number }) => ({ id: u.id, email: u.email, name: u.name, role: u.role });
		ctx.users = {
			async list() {
				return rt.auth.list({ limit: 100 }).items.map(view);
			},
			async get(id) {
				const user = rt.auth.get(id);
				return user ? view(user) : null;
			},
		};
	}

	if (caps.has("network:request")) {
		const unrestricted = caps.has("network:request:unrestricted");
		ctx.http = {
			async fetch(url, init) {
				let target = checkOutboundUrl(String(url), manifest.allowedHosts, unrestricted);
				let requestInit: RequestInit = { ...init, redirect: "manual" };
				for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
					const response = await rt.fetch(target.toString(), requestInit);
					const location = response.headers.get("location");
					if (response.status < 300 || response.status >= 400 || !location) return response;
					// Re-check every hop so a redirect cannot reach a private address.
					target = checkOutboundUrl(new URL(location, target).toString(), manifest.allowedHosts, unrestricted);
					if (response.status === 303) requestInit = { method: "GET", headers: requestInit.headers, redirect: "manual" };
				}
				throw new CrmError("NETWORK_DENIED", "Too many redirects", 502);
			},
		};
	}

	if (caps.has("email:send")) {
		ctx.email = {
			send: (message) => rt.mailer.send(message, writeScope, manifest.id),
			senders: async () => rt.mailer.pluginSenders(manifest.id),
		};
	}

	return ctx;
}
