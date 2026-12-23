import { CrmError } from "../db/driver.js";
import { PERMISSIONS, type Permission } from "../auth/auth.js";
import { schemaProblem, type JsonSchema } from "../json-schema.js";
import { isRecord } from "../util.js";
import {
	EXCLUSIVE_HOOKS,
	HOOK_NAMES,
	HOOK_CAPABILITY,
	normalizeCapabilities,
	PLUGIN_CAPABILITIES,
	type HookHandler,
	type HookName,
	type ManifestHook,
	type ManifestRoute,
	type McpTool,
	type NativePlugin,
	type PluginDefinition,
	type PluginManifest,
	type PluginSchema,
	type RouteHandler,
} from "./types.js";
import type { SeedCollection, SeedField } from "../schema/defaults.js";

const PLUGIN_ID = /^[a-z][a-z0-9-]{1,48}$/;
const SEMVER = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const NAME = /^[a-z][a-z0-9_-]{0,48}$/;
const SETTING_KEY = /^[a-zA-Z][a-zA-Z0-9_]{0,48}$/;
const ROUTE_NAME = /^[a-z][a-z0-9_/-]{0,63}$/;
const HOST = /^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$|^\*$/;

function fail(message: string): never {
	throw new CrmError("INVALID_PLUGIN", message, 400);
}

/**
 * Check a manifest from an untrusted source and return a normalized copy.
 * The host trusts nothing a sandboxed plugin says about itself beyond what
 * this function lets through.
 */
export function validateManifest(input: unknown): PluginManifest {
	if (!isRecord(input)) fail("Manifest must be an object");
	const m = input as Record<string, unknown>;
	if (typeof m.id !== "string" || !PLUGIN_ID.test(m.id)) fail(`Invalid plugin id "${String(m.id)}"`);
	if (typeof m.version !== "string" || !SEMVER.test(m.version)) fail(`Invalid version "${String(m.version)}"`);

	const capabilities = Array.isArray(m.capabilities) ? m.capabilities : [];
	for (const cap of capabilities) {
		if (!(PLUGIN_CAPABILITIES as readonly unknown[]).includes(cap)) fail(`Unknown capability "${String(cap)}"`);
	}
	const allowedHosts = Array.isArray(m.allowedHosts) ? m.allowedHosts.map(String) : [];
	for (const host of allowedHosts) if (!HOST.test(host)) fail(`Invalid allowed host "${host}"`);

	const storage: PluginManifest["storage"] = {};
	if (m.storage !== undefined) {
		if (!isRecord(m.storage)) fail("storage must be an object");
		for (const [name, config] of Object.entries(m.storage)) {
			if (!NAME.test(name)) fail(`Invalid storage collection "${name}"`);
			const read = (value: unknown): Array<string | string[]> => {
				const list: Array<string | string[]> = Array.isArray(value) ? value.map((index) => (Array.isArray(index) ? index.map(String) : String(index))) : [];
				for (const index of list) {
					const fields = [index].flat();
					if (!fields.length || fields.length > 5 || new Set(fields).size !== fields.length || fields.some((f) => !/^[a-zA-Z_][a-zA-Z0-9_]{0,48}$/.test(f))) fail(`Invalid index "${fields.join(",")}"`);
				}
				return list;
			};
			const uniqueIndexes = read(isRecord(config) ? config.uniqueIndexes : undefined);
			storage[name] = { indexes: read(isRecord(config) ? config.indexes : undefined), ...(uniqueIndexes.length && { uniqueIndexes }) };
		}
	}

	const settings: PluginManifest["settings"] = {};
	if (m.settings !== undefined) {
		if (!isRecord(m.settings)) fail("settings must be an object");
		for (const [key, field] of Object.entries(m.settings)) {
			if (!SETTING_KEY.test(key)) fail(`Invalid setting key "${key}"`);
			if (!isRecord(field) || !["string", "secret", "number", "boolean", "select"].includes(String(field.type))) {
				fail(`Invalid setting "${key}"`);
			}
			if (typeof field.label !== "string") fail(`Setting "${key}" needs a label`);
			settings[key] = field as unknown as PluginManifest["settings"][string];
		}
	}

	const hooks: ManifestHook[] = [];
	const seenHooks = new Set<string>();
	for (const raw of Array.isArray(m.hooks) ? m.hooks : []) {
		const hook = typeof raw === "string" ? { name: raw } : raw;
		if (!isRecord(hook) || !(HOOK_NAMES as readonly unknown[]).includes(hook.name)) fail(`Unknown hook "${String(isRecord(hook) ? hook.name : hook)}"`);
		if (seenHooks.has(String(hook.name))) fail(`Hook "${String(hook.name)}" declared twice`);
		const needs = HOOK_CAPABILITY[hook.name as HookName];
		if (needs && !normalizeCapabilities(capabilities as string[]).includes(needs)) fail(`Hook "${String(hook.name)}" needs the "${needs}" capability`);
		seenHooks.add(String(hook.name));
		const timeout = hook.timeout === undefined ? undefined : Number(hook.timeout);
		if (timeout !== undefined && (!Number.isFinite(timeout) || timeout < 1 || timeout > 30_000)) fail("Hook timeout must be 1–30000 ms");
		hooks.push({
			name: hook.name as HookName,
			priority: hook.priority === undefined ? undefined : Number(hook.priority),
			timeout,
			dependencies: Array.isArray(hook.dependencies) ? hook.dependencies.map(String) : undefined,
			errorPolicy: hook.errorPolicy === "continue" ? "continue" : hook.errorPolicy === "abort" ? "abort" : undefined,
		});
	}

	const routes: ManifestRoute[] = [];
	for (const raw of Array.isArray(m.routes) ? m.routes : []) {
		const route = typeof raw === "string" ? { name: raw } : raw;
		if (!isRecord(route) || typeof route.name !== "string" || !ROUTE_NAME.test(route.name)) fail("Invalid route");
		if (route.permission !== undefined && !PERMISSIONS.includes(String(route.permission) as Permission)) fail(`Unknown permission "${String(route.permission)}"`);
		routes.push({
			name: route.name,
			public: route.public === true,
			permission: route.permission as ManifestRoute["permission"],
		});
	}

	const admin = isRecord(m.admin) ? (m.admin as PluginManifest["admin"]) : {};
	const text = (value: unknown, max: number) => typeof value === "string" && !!value.trim() && value.length <= max;
	const pages = admin.pages ?? [];
	const widgets = admin.widgets ?? [];
	if (!Array.isArray(pages) || pages.length > 20 || pages.some((p) => !isRecord(p) || !text(p.path, 200) || !text(p.label, 60) || (p.icon !== undefined && !text(p.icon, 40)))) {
		fail("admin.pages must be a list of at most 20, each with a path and a label");
	}
	if (!Array.isArray(widgets) || widgets.length > 20 || widgets.some((w) => !isRecord(w) || !text(w.id, 64) || !text(w.title, 60) || (w.size !== undefined && !["third", "half", "full"].includes(String(w.size))))) {
		fail("admin.widgets must be a list of at most 20, each with an id and a title");
	}
	const panels = entryExtensions(admin.panels, "panel", "title") as unknown as NonNullable<PluginManifest["admin"]["panels"]>;
	const actions = entryExtensions(admin.actions, "action", "label").map((a, i) => {
		const raw = (admin.actions as unknown as Record<string, unknown>[])[i]!;
		return {
			...a,
			...(typeof raw.icon === "string" ? { icon: raw.icon.slice(0, 40) } : {}),
			...(typeof raw.confirm === "string" && raw.confirm.trim() ? { confirm: raw.confirm.trim().slice(0, 300) } : {}),
			...(raw.danger === true ? { danger: true } : {}),
		};
	}) as NonNullable<PluginManifest["admin"]["actions"]>;
	let alerts: PluginManifest["admin"]["alerts"];
	if (admin.alerts !== undefined) {
		const collections = isRecord(admin.alerts) ? admin.alerts.collections : undefined;
		if (!Array.isArray(collections) || !collections.length || collections.length > 20 || collections.some((c) => typeof c !== "string" || !COLLECTION_SLUG.test(c))) {
			fail("admin.alerts needs the collections it shows on");
		}
		alerts = { collections: [...new Set(collections as string[])] };
	}
	if ((pages.length || widgets.length || panels.length || actions.length || alerts) && !routes.some((r) => r.name === "admin" && !r.public)) {
		fail('Plugins with admin pages, widgets, panels, actions or alerts need a private "admin" route');
	}

	const schema = pluginSchema(m.schema);
	if ((schema.collections?.length || Object.keys(schema.fields ?? {}).length) && !capabilities.includes("schema:write")) {
		fail('Plugins that bring collections or fields need the "schema:write" capability');
	}

	return {
		id: m.id,
		version: m.version,
		name: typeof m.name === "string" && m.name ? m.name : m.id,
		description: typeof m.description === "string" ? m.description : undefined,
		author: typeof m.author === "string" ? m.author : undefined,
		capabilities: normalizeCapabilities(capabilities as string[]),
		allowedHosts,
		storage,
		settings,
		hooks,
		routes,
		admin: {
			pages,
			widgets,
			panels,
			actions,
			...(alerts && { alerts }),
		},
		schema,
		mcp: { tools: mcpTools(m.mcp, m.id, routes) },
	};
}

const TOOL_NAME = /^[a-z][a-z0-9_]{0,48}$/;
/** What MCP clients accept for a tool's full name. */
const MAX_TOOL_NAME = 64;

function mcpTools(value: unknown, pluginId: string, routes: ManifestRoute[]): McpTool[] {
	if (value === undefined) return [];
	if (!isRecord(value) || !Array.isArray(value.tools) || value.tools.length > 50) fail("mcp.tools must be a list of at most 50");
	const seen = new Set<string>();
	return value.tools.map((raw) => {
		if (!isRecord(raw) || typeof raw.name !== "string" || !TOOL_NAME.test(raw.name)) fail("Invalid tool name");
		const name = raw.name;
		if (`${pluginId}__${name}`.length > MAX_TOOL_NAME) fail(`Tool "${name}" is too long: with the plugin's id it must fit in ${MAX_TOOL_NAME} characters`);
		if (seen.has(name)) fail(`Tool "${name}" declared twice`);
		seen.add(name);
		if (typeof raw.description !== "string" || !raw.description.trim()) fail(`Tool "${name}" needs a description`);
		if (typeof raw.destructive !== "boolean") fail(`Tool "${name}" must say whether it is destructive`);
		const route = routes.find((r) => r.name === raw.route);
		if (!route || route.name === "admin" || route.public) fail(`Tool "${name}" needs a private route of this plugin other than "admin"`);
		// A route's default permission is reading. A tool that writes must not inherit that by omission.
		if (!route.permission) fail(`Route "${route.name}" must declare its permission to be the tool "${name}"`);
		const schema = (key: "inputSchema" | "outputSchema") => {
			const problem = schemaProblem(raw[key], key) ?? ((raw[key] as JsonSchema).type === "object" ? null : `${key} must have type "object"`);
			if (problem) fail(`Tool "${name}": ${problem}`);
			return raw[key] as JsonSchema;
		};
		return {
			name,
			description: raw.description.trim().slice(0, 1000),
			route: route.name,
			destructive: raw.destructive,
			inputSchema: schema("inputSchema"),
			...(raw.outputSchema !== undefined && { outputSchema: schema("outputSchema") }),
		};
	});
}

const COLLECTION_SLUG = /^[a-z][a-z0-9_]{0,59}$/;

/** Panels and actions: an id, a label and the collections whose entries show them. */
function entryExtensions(value: unknown, kind: string, labelKey: "title" | "label"): Array<{ id: string; collections: string[] } & Record<string, string | string[]>> {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.length > 20) fail(`admin.${kind}s must be a list of at most 20`);
	const seen = new Set<string>();
	return value.map((raw) => {
		if (!isRecord(raw) || typeof raw.id !== "string" || !NAME.test(raw.id)) fail(`Invalid ${kind} id`);
		if (seen.has(raw.id)) fail(`${kind} "${raw.id}" declared twice`);
		seen.add(raw.id);
		const label = raw[labelKey];
		if (typeof label !== "string" || !label.trim()) fail(`${kind} "${raw.id}" needs a ${labelKey}`);
		const collections = raw.collections;
		if (!Array.isArray(collections) || !collections.length || collections.some((c) => typeof c !== "string" || !COLLECTION_SLUG.test(c))) {
			fail(`${kind} "${raw.id}" needs the collections it shows on`);
		}
		return { id: raw.id, [labelKey]: label.trim().slice(0, 60), collections: [...new Set(collections as string[])] } as { id: string; collections: string[] } & Record<string, string>;
	});
}

/** Only the shape: the schema registry checks slugs, types and settings when the plugin is installed. */
function pluginSchema(value: unknown): PluginSchema {
	if (value === undefined) return {};
	if (!isRecord(value)) fail("schema must be an object");
	const fieldList = (fields: unknown, where: string) => {
		if (fields === undefined) return [];
		if (!Array.isArray(fields) || fields.length > 100) fail(`${where} must be a list of at most 100 fields`);
		for (const f of fields) if (!isRecord(f) || typeof f.slug !== "string" || typeof f.label !== "string" || typeof f.type !== "string") fail(`Invalid field in ${where}`);
		return fields as SeedField[];
	};
	const out: PluginSchema = {};
	if (value.collections !== undefined) {
		if (!Array.isArray(value.collections) || value.collections.length > 20) fail("schema.collections must be a list of at most 20");
		out.collections = value.collections.map((c) => {
			if (!isRecord(c) || typeof c.slug !== "string" || !COLLECTION_SLUG.test(c.slug) || typeof c.label !== "string") fail("Invalid collection in schema");
			if (c.scope !== "child" && c.scope !== "global") fail(`Collection "${c.slug}" must be child or global`);
			return { ...(c as unknown as SeedCollection), scope: c.scope, labelSingular: typeof c.labelSingular === "string" ? c.labelSingular : c.label, fields: fieldList(c.fields, `schema.collections.${c.slug}`) };
		});
	}
	if (value.fields !== undefined) {
		if (!isRecord(value.fields)) fail("schema.fields must be an object");
		out.fields = {};
		for (const [collection, fields] of Object.entries(value.fields)) {
			if (!COLLECTION_SLUG.test(collection)) fail(`Invalid collection "${collection}" in schema.fields`);
			out.fields[collection] = fieldList(fields, `schema.fields.${collection}`);
		}
	}
	return out;
}

/**
 * Define a native plugin. It runs in the workspace's Durable Object with the
 * same capability-scoped context a sandboxed plugin gets over the bridge.
 */
export function definePlugin(definition: PluginDefinition): NativePlugin {
	const hooks: NativePlugin["hooks"] = {};
	const manifestHooks: ManifestHook[] = [];
	for (const [name, entry] of Object.entries(definition.hooks ?? {})) {
		if (!entry) continue;
		const isConfig = typeof entry === "object";
		const handler = (isConfig ? entry.handler : entry) as HookHandler<HookName>;
		if (typeof handler !== "function") fail(`Hook "${name}" of "${definition.id}" has no handler`);
		(hooks as Record<string, unknown>)[name] = handler;
		const { handler: _h, ...options } = isConfig ? entry : { handler };
		manifestHooks.push({ name: name as HookName, ...options });
	}

	const routes: Record<string, RouteHandler> = {};
	const manifestRoutes: ManifestRoute[] = [];
	for (const [name, entry] of Object.entries(definition.routes ?? {})) {
		const isConfig = typeof entry === "object";
		routes[name] = isConfig ? entry.handler : entry;
		manifestRoutes.push({ name, public: isConfig ? entry.public : undefined, permission: isConfig ? entry.permission : undefined });
	}

	const manifest = validateManifest({
		id: definition.id,
		version: definition.version,
		name: definition.name,
		description: definition.description,
		author: definition.author,
		capabilities: definition.capabilities ?? [],
		allowedHosts: definition.allowedHosts ?? [],
		storage: definition.storage ?? {},
		settings: definition.settings ?? {},
		hooks: manifestHooks,
		routes: manifestRoutes,
		admin: definition.admin ?? {},
		schema: definition.schema,
		mcp: definition.mcp,
	});
	return { kind: "native", manifest, hooks, routes };
}

export function isExclusiveHook(name: HookName): boolean {
	return (EXCLUSIVE_HOOKS as readonly HookName[]).includes(name);
}
