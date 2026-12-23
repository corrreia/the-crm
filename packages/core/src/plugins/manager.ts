import { CrmError, one } from "../db/driver.js";
import type { WorkspaceRuntime } from "../workspace/runtime.js";
import { isRecord, nowIso, parseJson, sha256Hex } from "../util.js";
import { isErrorEnvelope, type ErrorEnvelope, type SandboxMeta } from "./bridge-client.js";
import { buildPluginContext, type InvocationScope } from "./context.js";
import { isExclusiveHook, validateManifest } from "./define.js";
import { dispatchBridgeCall, type SandboxRunner, type SandboxedPluginRef } from "./sandbox.js";
import { createSettings, dropPluginData, syncStorageIndexes } from "./storage.js";
import { can, type Permission, type Principal } from "../auth/auth.js";
import { HOOK_CAPABILITY } from "./types.js";
import type {
	CatalogEntry,
	HookName,
	ManifestHook,
	NativePlugin,
	PluginContext,
	PluginManifest,
	PluginSchema,
	RouteContext,
	RouteRequest,
} from "./types.js";

export interface InstalledPlugin {
	manifest: PluginManifest;
	source: "native" | "sandboxed";
	status: "active" | "inactive";
	installedAt: string;
	updatedAt: string;
	/** Present for native plugins whose code is in this deployment. */
	native?: NativePlugin;
	/** Present for sandboxed plugins. */
	sandboxed?: SandboxedPluginRef;
}

export interface Subscriber {
	plugin: InstalledPlugin;
	hook: Required<Pick<ManifestHook, "priority" | "timeout" | "errorPolicy">> & ManifestHook;
}

const MAX_CODE_BYTES = 1024 * 1024;

export class PluginManager {
	private cache: InstalledPlugin[] | null = null;
	private readonly catalogById: Map<string, CatalogEntry>;
	private readonly invocations = new Map<string, { pluginId: string; scope: InvocationScope; ctx?: PluginContext }>();

	constructor(
		private readonly rt: WorkspaceRuntime,
		catalog: CatalogEntry[],
		readonly sandbox: SandboxRunner | null,
	) {
		this.catalogById = new Map(catalog.map((entry) => [entry.manifest.id, entry]));
	}

	// ── Catalog & installed state ──

	catalog(): Array<{ manifest: PluginManifest; kind: "native" | "sandboxed"; installed: boolean; autoInstall: boolean }> {
		const installed = new Set(this.installed().map((p) => p.manifest.id));
		return [...this.catalogById.values()].map((entry) => ({
			manifest: entry.manifest,
			kind: entry.kind,
			installed: installed.has(entry.manifest.id),
			autoInstall: entry.autoInstall === true,
		}));
	}

	invalidate(): void {
		this.cache = null;
	}

	installed(): InstalledPlugin[] {
		if (this.cache) return this.cache;
		const rows = this.rt.db.all(`SELECT * FROM _crm_plugins ORDER BY installed_at, id`);
		this.cache = rows.map((row) => {
			const stored = parseJson<PluginManifest>(row.manifest, null as never);
			// Manifests stored before plugins had tools have no `mcp`.
			const manifest: PluginManifest = { ...stored, mcp: stored.mcp ?? { tools: [] } };
			const source = String(row.source) as InstalledPlugin["source"];
			const plugin: InstalledPlugin = {
				manifest,
				source,
				status: String(row.status) as InstalledPlugin["status"],
				installedAt: String(row.installed_at),
				updatedAt: String(row.updated_at),
			};
			if (source === "native") {
				const entry = this.catalogById.get(manifest.id);
				// A native plugin removed from the deployment stays installed but inert.
				if (entry?.kind === "native") {
					plugin.native = entry;
					// Its pages, widgets and hooks are the deployment's; what it may do stays what was granted at install.
					plugin.manifest = { ...entry.manifest, capabilities: manifest.capabilities.filter((c) => entry.manifest.capabilities.includes(c)) };
				}
			} else {
				plugin.sandboxed = {
					manifest,
					code: String(row.code ?? ""),
					codeHash: String(row.code_hash ?? ""),
				};
			}
			return plugin;
		});
		return this.cache;
	}

	get(id: string): InstalledPlugin | null {
		return this.installed().find((p) => p.manifest.id === id) ?? null;
	}

	require(id: string): InstalledPlugin {
		const plugin = this.get(id);
		if (!plugin) throw new CrmError("PLUGIN_NOT_FOUND", `Plugin "${id}" is not installed`, 404);
		return plugin;
	}

	settingsFor(plugin: InstalledPlugin) {
		return createSettings(this.rt.db, plugin.manifest, this.rt.secrets);
	}

	active(): InstalledPlugin[] {
		return this.installed().filter((p) => p.status === "active" && this.runnable(p));
	}

	private runnable(p: InstalledPlugin): boolean {
		return p.source === "native" ? !!p.native : !!this.sandbox;
	}

	// ── Install / lifecycle ──

	/**
	 * Install from the deployment's catalog by id, or a sandboxed bundle
	 * uploaded by the workspace. Installing an installed plugin upgrades it; if
	 * the new version reaches further, `accept` must name what it adds.
	 */
	async install(source: { id: string } | { manifest: unknown; code: string }, accept: readonly string[] = []): Promise<InstalledPlugin> {
		let manifest: PluginManifest;
		let kind: "native" | "sandboxed";
		let code: string | null = null;
		if ("id" in source) {
			const entry = this.catalogById.get(source.id);
			if (!entry) throw new CrmError("PLUGIN_NOT_FOUND", `No plugin "${source.id}" in the catalog`, 404);
			manifest = entry.manifest;
			kind = entry.kind;
			if (entry.kind === "sandboxed") code = entry.code;
		} else {
			manifest = validateManifest(source.manifest);
			kind = "sandboxed";
			if (typeof source.code !== "string" || !source.code.trim()) throw new CrmError("INVALID_PLUGIN", "Plugin code is empty");
			if (new TextEncoder().encode(source.code).byteLength > MAX_CODE_BYTES) {
				throw new CrmError("INVALID_PLUGIN", "Plugin bundles are limited to 1 MiB", 413);
			}
			const catalogEntry = this.catalogById.get(manifest.id);
			if (catalogEntry?.kind === "native") {
				throw new CrmError("PLUGIN_CONFLICT", `"${manifest.id}" is a native plugin of this deployment`, 409);
			}
			code = source.code;
		}
		if (kind === "sandboxed" && !this.sandbox) {
			throw new CrmError("SANDBOX_UNAVAILABLE", "Sandboxed plugins are not available on this deployment", 501);
		}

		const existing = this.get(manifest.id);
		// The stored manifest, not `existing.manifest`: a native plugin's is already the deployment's new one.
		const stored = existing ? this.storedManifest(manifest.id) : null;
		const previous = stored?.schema;
		const added = stored ? addedAccess(stored, manifest) : [];
		if (added.some((a) => !accept.includes(a))) {
			throw new CrmError("CAPABILITY_ESCALATION", `Version ${manifest.version} of "${manifest.id}" asks for more access: ${added.join(", ")}`, 409, { added });
		}
		const now = nowIso();
		const codeHash = code === null ? null : await sha256Hex(code);
		const bringsSchema = !!(manifest.schema.collections?.length || Object.keys(manifest.schema.fields ?? {}).length);
		const write = () => {
			syncStorageIndexes(this.rt.db, manifest, stored);
			if (bringsSchema) this.rt.schema.applyPluginSchema(manifest.id, manifest.schema, previous);
			if (existing) {
				this.rt.db.run(
					`UPDATE _crm_plugins SET version = ?, source = ?, manifest = ?, code = ?, code_hash = ?, updated_at = ? WHERE id = ?`,
					[manifest.version, kind, JSON.stringify(manifest), code, codeHash, now, manifest.id],
				);
			} else {
				this.rt.db.run(
					`INSERT INTO _crm_plugins (id, version, source, status, manifest, code, code_hash, installed_at, updated_at)
					 VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?)`,
					[manifest.id, manifest.version, kind, JSON.stringify(manifest), code, codeHash, now, now],
				);
			}
		};
		if (bringsSchema) this.rt.changeSchema(write);
		else this.rt.db.transaction(write);
		this.endInvocations(manifest.id);
		this.invalidate();
		const plugin = this.require(manifest.id);
		try {
			const event = { pluginId: manifest.id, version: manifest.version };
			if (!existing) await this.runLifecycle(plugin, "plugin:install", event);
			if (plugin.status === "active") await this.runLifecycle(plugin, "plugin:activate", event);
		} catch (error) {
			if (!existing) {
				this.rt.db.transaction(() => {
					this.rt.db.run(`DELETE FROM _crm_plugins WHERE id = ?`, [manifest.id]);
					dropPluginData(this.rt.db, manifest);
					this.rt.schema.releasePlugin(manifest.id);
				});
				this.invalidate();
			}
			throw error;
		}
		this.rt.log({ level: "info", message: `Installed ${manifest.id}@${manifest.version}`, plugin: manifest.id });
		return this.require(manifest.id);
	}

	/** As installed: for a native plugin, `get()` has the deployment's instead. */
	private storedManifest(id: string): PluginManifest | null {
		return parseJson<PluginManifest | null>(one(this.rt.db, `SELECT manifest FROM _crm_plugins WHERE id = ?`, [id])?.manifest, null);
	}

	/** What the catalog has beyond the installed plugin: a newer version, or access it asks for and was not given. */
	updateFor(plugin: InstalledPlugin): { version: string; access: string[] } | null {
		const entry = this.catalogById.get(plugin.manifest.id);
		const stored = entry && entry.kind === plugin.source ? this.storedManifest(plugin.manifest.id) : null;
		if (!entry || !stored) return null;
		const access = addedAccess(stored, entry.manifest);
		// Native code follows the deployment by itself; only its access waits for the workspace.
		const pending = entry.kind === "native" ? access.length > 0 : newer(entry.manifest.version, stored.version);
		return pending ? { version: entry.manifest.version, access } : null;
	}

	/**
	 * A deployment can ship a newer native plugin: bring in its storage and
	 * schema, within the capabilities granted when it was installed.
	 */
	syncNative(): void {
		for (const plugin of this.installed()) {
			if (!plugin.native) continue;
			const stored = one(this.rt.db, `SELECT version, manifest FROM _crm_plugins WHERE id = ?`, [plugin.manifest.id]);
			if (String(stored?.version) === plugin.manifest.version) continue;
			const manifest = plugin.manifest;
			const bringsSchema = manifest.capabilities.includes("schema:write") && !!(manifest.schema.collections?.length || Object.keys(manifest.schema.fields ?? {}).length);
			try {
				const write = () => {
					syncStorageIndexes(this.rt.db, manifest, parseJson<PluginManifest | null>(stored?.manifest, null));
					if (bringsSchema) this.rt.schema.applyPluginSchema(manifest.id, manifest.schema, storedSchema(stored?.manifest));
					this.rt.db.run(`UPDATE _crm_plugins SET version = ?, manifest = ?, updated_at = ? WHERE id = ?`, [
						manifest.version,
						JSON.stringify(manifest),
						nowIso(),
						manifest.id,
					]);
				};
				if (bringsSchema) this.rt.changeSchema(write);
				else this.rt.db.transaction(write);
				this.rt.log({ level: "info", message: `Upgraded ${manifest.id} to ${manifest.version}`, plugin: manifest.id });
			} catch (error) {
				this.rt.log({ level: "error", message: `Upgrade of ${manifest.id} to ${manifest.version} failed`, plugin: manifest.id, data: String(error) });
			}
		}
		this.invalidate();
	}

	async setStatus(id: string, status: "active" | "inactive"): Promise<InstalledPlugin> {
		const plugin = this.require(id);
		if (plugin.status === status) return plugin;
		if (status === "active" && !this.runnable(plugin)) {
			throw new CrmError("PLUGIN_UNAVAILABLE", `Plugin "${id}" cannot run on this deployment`, 409);
		}
		const event = { pluginId: id, version: plugin.manifest.version };
		if (status === "inactive") await this.runLifecycle(plugin, "plugin:deactivate", event).catch(() => {});
		this.rt.db.run(`UPDATE _crm_plugins SET status = ?, updated_at = ? WHERE id = ?`, [status, nowIso(), id]);
		if (status === "inactive") this.endInvocations(id);
		this.invalidate();
		const next = this.require(id);
		if (status === "active") await this.runLifecycle(next, "plugin:activate", event);
		return next;
	}

	async uninstall(id: string): Promise<void> {
		const plugin = this.require(id);
		if (plugin.status === "active" && this.runnable(plugin)) {
			await this.runLifecycle(plugin, "plugin:uninstall", { pluginId: id, version: plugin.manifest.version }).catch((error) =>
				this.rt.log({ level: "warn", plugin: id, message: "uninstall hook failed", data: String(error) }),
			);
		}
		this.rt.db.transaction(() => {
			this.rt.db.run(`DELETE FROM _crm_plugins WHERE id = ?`, [id]);
			this.rt.db.run(`DELETE FROM _crm_deliveries WHERE plugin_id = ?`, [id]);
			this.rt.db.run(`DELETE FROM _crm_meta WHERE key LIKE 'provider:%' AND value = ?`, [id]);
			this.rt.db.run(`DELETE FROM _crm_plugin_senders WHERE plugin_id = ?`, [id]);
			dropPluginData(this.rt.db, plugin.manifest);
			this.rt.schema.releasePlugin(id);
		});
		this.endInvocations(id);
		this.invalidate();
	}

	private async runLifecycle(plugin: InstalledPlugin, hook: HookName, event: unknown): Promise<void> {
		const declared = plugin.manifest.hooks.find((h) => h.name === hook);
		if (!declared || !this.runnable(plugin)) return;
		await this.invoke(plugin, hook, event, { origin: { source: "system" }, depth: 0 }, declared.timeout ?? 10_000);
	}

	// ── Hooks ──

	/** Active plugins subscribed to a hook, in execution order. */
	subscribers(hook: HookName, opts: { exclude?: string } = {}): Subscriber[] {
		const subs: Subscriber[] = [];
		for (const plugin of this.active()) {
			if (plugin.manifest.id === opts.exclude) continue;
			const declared = plugin.manifest.hooks.find((h) => h.name === hook);
			if (!declared) continue;
			// Manifests stored before hooks needed a capability are held to the rule too.
			const needs = HOOK_CAPABILITY[hook];
			if (needs && !plugin.manifest.capabilities.includes(needs)) continue;
			subs.push({
				plugin,
				hook: { ...declared, priority: declared.priority ?? 100, timeout: declared.timeout ?? 5000, errorPolicy: declared.errorPolicy ?? "abort" },
			});
		}
		subs.sort((a, b) => a.hook.priority - b.hook.priority || a.plugin.manifest.id.localeCompare(b.plugin.manifest.id));
		// Honour declared dependencies: a hook runs after the plugins it names.
		const ordered: Subscriber[] = [];
		const placed = new Set<string>();
		const pending = [...subs];
		while (pending.length) {
			const index = pending.findIndex((s) =>
				(s.hook.dependencies ?? []).every((dep) => placed.has(dep) || !pending.some((p) => p.plugin.manifest.id === dep)),
			);
			// A dependency cycle: fall back to priority order for the rest.
			const [next] = pending.splice(index === -1 ? 0 : index, 1);
			ordered.push(next!);
			placed.add(next!.plugin.manifest.id);
		}
		return ordered;
	}

	/** Plugins that may answer an exclusive hook: those that declare it and were given its capability. */
	providers(hook: HookName): InstalledPlugin[] {
		const needs = HOOK_CAPABILITY[hook];
		return this.active().filter((p) => p.manifest.hooks.some((h) => h.name === hook) && (!needs || p.manifest.capabilities.includes(needs)));
	}

	/** The single provider for an exclusive hook, chosen by an admin or the only candidate. */
	provider(hook: HookName): InstalledPlugin | null {
		const candidates = this.providers(hook);
		const chosen = one(this.rt.db, `SELECT value FROM _crm_meta WHERE key = ?`, [`provider:${hook}`])?.value;
		return candidates.find((p) => p.manifest.id === chosen) ?? (candidates.length === 1 ? candidates[0]! : null);
	}

	setProvider(hook: HookName, pluginId: string | null): void {
		if (!isExclusiveHook(hook)) throw new CrmError("NOT_EXCLUSIVE", `"${hook}" is not an exclusive hook`);
		if (pluginId === null) {
			this.rt.db.run(`DELETE FROM _crm_meta WHERE key = ?`, [`provider:${hook}`]);
			return;
		}
		const plugin = this.require(pluginId);
		if (!plugin.manifest.hooks.some((h) => h.name === hook)) throw new CrmError("NOT_A_PROVIDER", `${pluginId} does not provide ${hook}`);
		this.rt.db.run(`INSERT INTO _crm_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`, [
			`provider:${hook}`,
			pluginId,
		]);
	}

	/** Run one plugin's handler for a hook, within its timeout. */
	async invoke(plugin: InstalledPlugin, hook: HookName, event: unknown, scope: InvocationScope, timeoutMs: number): Promise<unknown> {
		const id = plugin.manifest.id;
		return this.withTimeout(`${id} ${hook}`, timeoutMs, async (signal) => {
			if (plugin.native) {
				const handler = plugin.native.hooks[hook] as ((e: unknown, c: PluginContext) => unknown) | undefined;
				if (!handler) return undefined;
				return handler(structuredClone(event), buildPluginContext(this.rt, plugin.manifest, scope));
			}
			if (plugin.sandboxed && this.sandbox) {
				return unwrap(
					await this.withInvocation(id, scope, signal, (invocationId) =>
						this.sandbox!.invokeHook(plugin.sandboxed!, hook, event, invocationId, this.sandboxMeta(plugin)),
					),
				);
			}
			throw new CrmError("PLUGIN_UNAVAILABLE", `Plugin "${id}" cannot run`, 503);
		});
	}

	// ── Routes ──

	async invokeRoute(
		pluginId: string,
		route: string,
		payload: { input: unknown; request: RouteRequest; user: RouteContext["user"]; ui?: RouteContext["ui"] },
		access: { public: boolean; principal: Principal | null },
	): Promise<unknown> {
		const plugin = this.get(pluginId);
		if (!plugin || plugin.status !== "active" || !this.runnable(plugin)) {
			throw new CrmError("PLUGIN_NOT_FOUND", `Plugin "${pluginId}" is not active`, 404);
		}
		const declared = plugin.manifest.routes.find((r) => r.name === route);
		if (!declared) throw new CrmError("ROUTE_NOT_FOUND", `Plugin "${pluginId}" has no route "${route}"`, 404);
		if (access.public !== (declared.public === true)) {
			throw new CrmError("ROUTE_NOT_FOUND", `Plugin "${pluginId}" has no ${access.public ? "public" : "private"} route "${route}"`, 404);
		}
		if (!access.public) {
			const permission: Permission = declared.permission ?? "entries:read";
			if (!can(access.principal, permission)) throw new CrmError("FORBIDDEN", `This route needs ${permission}`, 403);
		}
		const scope: InvocationScope = {
			origin: payload.user ? { source: "api", userId: payload.user.id } : { source: "system" },
			depth: 0,
			...(access.principal && !can(access.principal, "entries:write") && { readOnly: true }),
		};
		try {
			return await this.withTimeout(`${pluginId} route ${route}`, 30_000, async (signal) => {
				if (plugin.native) {
					const handler = plugin.native.routes[route];
					if (!handler) throw new CrmError("ROUTE_NOT_FOUND", `Plugin "${pluginId}" has no route "${route}"`, 404);
					const ctx = buildPluginContext(this.rt, plugin.manifest, scope);
					return (await handler({ ...ctx, input: payload.input, request: payload.request, user: payload.user, ui: payload.ui ?? null })) ?? null;
				}
				return unwrap(
					await this.withInvocation(pluginId, scope, signal, (invocationId) =>
						this.sandbox!.invokeRoute(plugin.sandboxed!, route, { ...payload, ui: payload.ui ?? null }, invocationId, this.sandboxMeta(plugin)),
					),
				);
			});
		} catch (error) {
			throw toRouteError(this.rt, pluginId, error);
		}
	}

	// ── Sandbox bridge ──

	private sandboxMeta(plugin: InstalledPlugin): SandboxMeta {
		return {
			plugin: { id: plugin.manifest.id, version: plugin.manifest.version },
			workspace: this.rt.workspaceInfo(),
			capabilities: plugin.manifest.capabilities,
			storage: Object.keys(plugin.manifest.storage),
		};
	}

	/**
	 * Entry point for a sandboxed plugin's context calls. `pluginId` comes
	 * from the host-set binding props, never from the plugin.
	 */
	async bridgeCall(pluginId: string, invocationId: string, path: string, args: unknown[]): Promise<unknown> {
		const invocation = this.invocations.get(invocationId);
		if (!invocation || invocation.pluginId !== pluginId) {
			throw new CrmError("BRIDGE_DENIED", "No such invocation for this plugin", 403);
		}
		const plugin = this.get(pluginId);
		if (!plugin) throw new CrmError("BRIDGE_DENIED", "Plugin is not installed", 403);
		invocation.ctx ??= buildPluginContext(this.rt, plugin.manifest, invocation.scope);
		try {
			return await dispatchBridgeCall(invocation.ctx, path, Array.isArray(args) ? args : []);
		} catch (error) {
			// Workers RPC keeps only an error's message, so a refusal goes back as a value and the bridge client throws it with its code and status.
			if (!(error instanceof CrmError)) throw error;
			return { __crmError: { message: error.message, status: error.status, code: error.code } } satisfies ErrorEnvelope;
		}
	}

	private async withInvocation<T>(pluginId: string, scope: InvocationScope, signal: AbortSignal, fn: (invocationId: string) => Promise<T>): Promise<T> {
		const invocationId = crypto.randomUUID();
		// A handler that never settles must not keep its access past its time.
		signal.addEventListener("abort", () => this.invocations.delete(invocationId));
		this.invocations.set(invocationId, { pluginId, scope });
		try {
			return await fn(invocationId);
		} finally {
			this.invocations.delete(invocationId);
		}
	}

	/** Calls still running lose their access: the plugin was turned off, replaced or removed. */
	private endInvocations(pluginId: string): void {
		for (const [id, invocation] of this.invocations) if (invocation.pluginId === pluginId) this.invocations.delete(id);
	}

	private async withTimeout<T>(label: string, ms: number, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				controller.abort();
				reject(new CrmError("PLUGIN_TIMEOUT", `${label} timed out after ${ms}ms`, 504));
			}, ms);
		});
		try {
			return await Promise.race([fn(controller.signal), timeout]);
		} finally {
			if (timer !== undefined) clearTimeout(timer);
		}
	}
}

function unwrap(value: unknown): unknown {
	if (isErrorEnvelope(value)) {
		const { message, status, code } = value.__crmError;
		throw Object.assign(new Error(message), { status, code });
	}
	return value;
}

/** Plugin errors reach clients only when the plugin marked them as 4xx. */
function toRouteError(rt: WorkspaceRuntime, pluginId: string, error: unknown): CrmError {
	if (error instanceof CrmError) return error;
	const status = isRecord(error) && typeof error.status === "number" ? error.status : 500;
	const message = error instanceof Error ? error.message : String(error);
	if (status >= 400 && status < 500) {
		const code = isRecord(error) && typeof error.code === "string" ? error.code : "PLUGIN_ERROR";
		return new CrmError(code, message, status);
	}
	rt.log({ level: "error", plugin: pluginId, message: "route failed", data: message });
	return new CrmError("PLUGIN_ERROR", `Plugin ${pluginId} failed`, 502);
}

export function isCancel(value: unknown): value is { cancel: true; reason: string } {
	return isRecord(value) && value.cancel === true;
}

/** Everything a plugin reaches, as people read it: capabilities, `host:<name>` for addresses and `public:<route>` for what anyone can call. */
export function accessOf(m: PluginManifest): string[] {
	const hosts = m.capabilities.includes("network:request") ? (m.allowedHosts ?? []) : [];
	return [...m.capabilities, ...hosts.map((h) => `host:${h}`), ...m.routes.filter((r) => r.public).map((r) => `public:${r.name}`)];
}

/** What `next` may reach that `granted` could not. */
function addedAccess(granted: PluginManifest, next: PluginManifest): string[] {
	const had = new Set(accessOf(granted));
	const anywhere = had.has("network:request:unrestricted") || had.has("host:*");
	return accessOf(next).filter((a) => !had.has(a) && !(anywhere && a.startsWith("host:")));
}

function newer(a: string, b: string): boolean {
	// Pre-release labels are left out: "1.2.0-beta" is not offered over "1.2.0", nor the other way round.
	const [x, y] = [a, b].map((v) => v.split(/[-+]/)[0]!) as [string, string];
	return x.localeCompare(y, "en", { numeric: true }) > 0;
}

function storedSchema(raw: unknown): PluginSchema | undefined {
	if (typeof raw !== "string") return undefined;
	try {
		return (JSON.parse(raw) as { schema?: PluginSchema }).schema;
	} catch {
		return undefined;
	}
}
