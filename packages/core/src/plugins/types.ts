
import type { BlockInteraction, BlockResponse } from "@the-crm/blocks/server";
import type { Permission } from "../auth/auth.js";
import type { Entry, ListQuery } from "../entries/table.js";
import type { SeedCollection, SeedField } from "../schema/defaults.js";
import type { CollectionDef } from "../schema/types.js";
import type { JsonSchema } from "../json-schema.js";

export type { BlockInteraction, BlockResponse };
export type { JsonSchema, Permission };

// ── Capabilities ────────────────────────────────────────────────────────────

/**
 * What a plugin may touch, in EmDash's vocabulary. The host builds each
 * plugin's context from these and nothing else: an API a plugin did not
 * declare is simply not there, for native and sandboxed plugins alike.
 */
export const PLUGIN_CAPABILITIES = [
	"entries:read",
	"entries:write",
	"entries:delete",
	"schema:read",
	"schema:write",
	"users:read",
	"email:send",
	"email:events",
	"email:transport",
	"network:request",
	"network:request:unrestricted",
] as const;

export type PluginCapability = (typeof PLUGIN_CAPABILITIES)[number];

export const CAPABILITY_IMPLICATIONS: ReadonlyArray<readonly [PluginCapability, PluginCapability]> = [
	["entries:write", "entries:read"],
	["entries:delete", "entries:read"],
	["schema:write", "schema:read"],
	["network:request:unrestricted", "network:request"],
];

export function normalizeCapabilities(caps: readonly string[]): PluginCapability[] {
	const set = new Set(caps.filter((c): c is PluginCapability => (PLUGIN_CAPABILITIES as readonly string[]).includes(c)));
	for (const [granted, implied] of CAPABILITY_IMPLICATIONS) if (set.has(granted)) set.add(implied);
	return [...set].sort();
}

// ── Hooks ───────────────────────────────────────────────────────────────────

export type Origin =
	/** `via`: something a person let in with OAuth made the change, acting as them: an AI assistant (`mcp`), or an app over /api/connect (`connect`). */
	| { source: "api"; userId: string | null; via?: "mcp" | "connect" }
	| { source: "plugin"; pluginId: string }
	| { source: "system" };

export interface EntryBeforeSaveEvent {
	collection: string;
	/** Absent when creating. */
	id?: string;
	isNew: boolean;
	/** The customer the entry belongs to; null for global collections. */
	customerId: string | null;
	/** The fields being written. Return a new object to change them. */
	data: Record<string, unknown>;
	previous: Entry | null;
	origin: Origin;
}
export interface EntryAfterSaveEvent {
	collection: string;
	entry: Entry;
	previous: Entry | null;
	isNew: boolean;
	/** Field slugs whose value changed. */
	changes: string[];
	origin: Origin;
}
export interface EntryBeforeDeleteEvent {
	collection: string;
	entry: Entry;
	/** False when the entry goes to the trash. */
	permanent: boolean;
	origin: Origin;
}
export interface EntryAfterDeleteEvent {
	collection: string;
	entry: Entry;
	permanent: boolean;
	origin: Origin;
}

export interface EmailMessage {
	to: string;
	subject: string;
	text: string;
	html?: string;
	from?: string;
	replyTo?: string;
	/** Log the email as a note on this customer. */
	customerId?: string;
}
export interface EmailBeforeSendEvent {
	message: EmailMessage;
	origin: Origin;
}
export interface EmailDeliverEvent {
	message: EmailMessage;
}
export interface EmailAfterSendEvent {
	message: EmailMessage;
	provider: string;
	origin: Origin;
}

export interface CronEvent {
	name: string;
	data: Record<string, unknown>;
	scheduledAt: string;
}
export interface LifecycleEvent {
	pluginId: string;
	version: string;
}

/** Cancel a "before" hook's operation with a reason shown to the user. */
export type Cancel = { cancel: true; reason: string };

/** Every hook, its event, and what a handler may return. */
export interface HookSignatures {
	"plugin:install": [LifecycleEvent, void];
	"plugin:activate": [LifecycleEvent, void];
	"plugin:deactivate": [LifecycleEvent, void];
	"plugin:uninstall": [LifecycleEvent, void];
	"entry:beforeSave": [EntryBeforeSaveEvent, Record<string, unknown> | Cancel | void];
	"entry:afterSave": [EntryAfterSaveEvent, void];
	"entry:beforeDelete": [EntryBeforeDeleteEvent, Cancel | void];
	"entry:afterDelete": [EntryAfterDeleteEvent, void];
	"email:beforeSend": [EmailBeforeSendEvent, EmailMessage | Cancel | void];
	"email:deliver": [EmailDeliverEvent, void];
	"email:afterSend": [EmailAfterSendEvent, void];
	cron: [CronEvent, void];
}

export type HookName = keyof HookSignatures;

/**
 * What a plugin must hold to subscribe to a hook. Hook events carry whole
 * entries and whole emails, so subscribing is reading: without this a plugin
 * with no capabilities at all would see every save and every message.
 */
export const HOOK_CAPABILITY: Partial<Record<HookName, PluginCapability>> = {
	"entry:beforeSave": "entries:read",
	"entry:afterSave": "entries:read",
	"entry:beforeDelete": "entries:read",
	"entry:afterDelete": "entries:read",
	"email:beforeSend": "email:events",
	"email:afterSend": "email:events",
	"email:deliver": "email:transport",
};
export const HOOK_NAMES = [
	"plugin:install",
	"plugin:activate",
	"plugin:deactivate",
	"plugin:uninstall",
	"entry:beforeSave",
	"entry:afterSave",
	"entry:beforeDelete",
	"entry:afterDelete",
	"email:beforeSend",
	"email:deliver",
	"email:afterSend",
	"cron",
] as const satisfies readonly HookName[];

/** Hooks delivered through the durable outbox, after the write commits. */
export const AFTER_HOOKS = ["entry:afterSave", "entry:afterDelete", "email:afterSend"] as const satisfies readonly HookName[];
export type AfterHookName = (typeof AFTER_HOOKS)[number];

/** Hooks with a single, admin-chosen provider instead of a pipeline. */
export const EXCLUSIVE_HOOKS = ["email:deliver"] as const satisfies readonly HookName[];

export type HookHandler<H extends HookName> = (
	event: HookSignatures[H][0],
	ctx: PluginContext,
) => Promise<HookSignatures[H][1]> | HookSignatures[H][1];

export interface HookOptions {
	/** Lower runs first. Default 100. */
	priority?: number;
	/** Milliseconds before the invocation is abandoned. Default 5000. */
	timeout?: number;
	/** Run after these plugins' handlers for the same hook. */
	dependencies?: string[];
	/** "abort" fails the operation (before hooks only); "continue" logs and moves on. */
	errorPolicy?: "abort" | "continue";
}

export type HookEntry<H extends HookName> = HookHandler<H> | (HookOptions & { handler: HookHandler<H> });
export type PluginHooks = { [H in HookName]?: HookEntry<H> };

// ── Routes ──────────────────────────────────────────────────────────────────

export interface RouteRequest {
	method: string;
	url: string;
	headers: Record<string, string>;
}

/**
 * Where an `admin` route call comes from, when it is about one entry. The
 * host fills it in from the panel or action the plugin declared and the
 * entry it loaded itself; nothing the app sends about the entry is trusted.
 */
export interface EntryUi {
	surface: "entry-panel" | "entry-action" | "entry-alerts";
	/** The id of the panel or action in the manifest. */
	extensionId: string;
	entry: Entry;
}

export interface RouteContext<TInput = unknown> extends PluginContext {
	input: TInput;
	request: RouteRequest;
	/** The authenticated caller; null on public routes. */
	user: { id: string; email: string; name: string | null; role: number } | null;
	/** Set for the `admin` route when the call comes from an entry's panel or action. */
	ui: EntryUi | null;
}

export type RouteHandler = (ctx: RouteContext) => Promise<unknown> | unknown;

export interface RouteOptions {
	/** Callable without signing in. */
	public?: boolean;
	/** Permission a caller needs for a private route. Default "entries:read". */
	permission?: Permission;
}

export type RouteEntry = RouteHandler | (RouteOptions & { handler: RouteHandler });

// ── Settings & storage ──────────────────────────────────────────────────────

export type SettingField =
	| { type: "string"; label: string; description?: string; default?: string; multiline?: boolean }
	| { type: "secret"; label: string; description?: string }
	| { type: "number"; label: string; description?: string; default?: number; min?: number; max?: number }
	| { type: "boolean"; label: string; description?: string; default?: boolean }
	| { type: "select"; label: string; description?: string; default?: string; options: Array<{ value: string; label: string }> };

export interface StorageCollectionConfig {
	/** Fields to index for `query` filters and sort; a list of fields is one index over all of them, in that order. */
	indexes?: Array<string | string[]>;
	/** Also indexed, and `put` fails with UNIQUE_CONFLICT when another item has the same values. Items missing a field never clash. */
	uniqueIndexes?: Array<string | string[]>;
}

// ── Admin extensions ────────────────────────────────────────────────────────

/**
 * Pages and dashboard widgets drawn with EmDash's Block Kit. The admin posts
 * a BlockInteraction to the plugin's `admin` route, which returns blocks.
 */
export interface AdminExtensions {
	pages?: Array<{ path: string; label: string; icon?: string }>;
	widgets?: Array<{ id: string; title: string; size?: "third" | "half" | "full" }>;
	/** Blocks shown on the page of each entry of these collections. */
	panels?: Array<{ id: string; title: string; collections: string[] }>;
	/**
	 * Buttons on the page of each entry of these collections. The `admin`
	 * route gets `{ type: "entry_action", action }` and returns a toast,
	 * `refresh` or `navigate`. Running one, like using a panel's buttons and forms, needs `entries:write`.
	 */
	actions?: Array<{ id: string; label: string; collections: string[]; icon?: string; confirm?: string; danger?: boolean }>;
	/**
	 * Short warnings at the top of the page of each entry of these
	 * collections: what an agent should know before anything else. The
	 * `admin` route gets `{ type: "alerts_load" }` with `ctx.ui.entry` and
	 * answers `{ alerts: EntryAlert[] }`.
	 */
	alerts?: { collections: string[] };
}

export interface EntryAlert {
	title: string;
	description?: string;
	tone: "info" | "success" | "warning" | "danger";
}

/**
 * Collections and fields a plugin brings, created when it is installed
 * (`schema:write`). They are the plugin's while it is installed, so nobody
 * deletes them from under it; uninstalling leaves them, and their data, to the workspace.
 */
export interface PluginSchema {
	/** New collections, `child` (per customer) or `global`. */
	collections?: Array<SeedCollection & { scope: "child" | "global" }>;
	/** New fields on existing collections, by collection slug. */
	fields?: Record<string, SeedField[]>;
}

// ── Manifest ────────────────────────────────────────────────────────────────

/**
 * A route AI assistants can call as a tool, over MCP. The tool needs what
 * its route needs: the route must be private and declare its `permission`.
 */
export interface McpTool {
	/** Assistants see it as `<pluginId>__<name>`. */
	name: string;
	/** What it does and when to use it: this is all an assistant goes by. */
	description: string;
	route: string;
	/** It deletes, or does what cannot be undone. Assistants ask a person first. */
	destructive: boolean;
	/** JSON Schema of `ctx.input`; the host checks it before calling the route. */
	inputSchema: JsonSchema;
	/** JSON Schema of the route's answer, an object; the host checks that too. */
	outputSchema?: JsonSchema;
}

export interface McpExtensions {
	tools: McpTool[];
}

export interface ManifestHook extends HookOptions {
	name: HookName;
}

export interface ManifestRoute extends RouteOptions {
	name: string;
}

/**
 * Everything the host needs to know about a plugin without running it.
 * A sandboxed plugin ships this next to its code; a native plugin's
 * manifest is derived from its definition.
 */
export interface PluginManifest {
	id: string;
	version: string;
	name: string;
	description?: string;
	author?: string;
	capabilities: PluginCapability[];
	/** Hosts reachable through ctx.http with `network:request`. Wildcards: `*.example.com`. */
	allowedHosts: string[];
	storage: Record<string, StorageCollectionConfig>;
	settings: Record<string, SettingField>;
	hooks: ManifestHook[];
	routes: ManifestRoute[];
	admin: AdminExtensions;
	schema: PluginSchema;
	mcp: McpExtensions;
}

// ── Plugin context ──────────────────────────────────────────────────────────

export interface LogAccess {
	debug(message: string, data?: unknown): void;
	info(message: string, data?: unknown): void;
	warn(message: string, data?: unknown): void;
	error(message: string, data?: unknown): void;
}

export interface KVAccess {
	get<T = unknown>(key: string): Promise<T | null>;
	set(key: string, value: unknown): Promise<void>;
	delete(key: string): Promise<boolean>;
	list(prefix?: string): Promise<Array<{ key: string; value: unknown }>>;
}

export interface SettingsAccess {
	get<T = unknown>(key: string): Promise<T | null>;
	all(): Promise<Record<string, unknown>>;
	set(key: string, value: unknown): Promise<void>;
}

export type StorageWhere = Record<
	string,
	string | number | boolean | null | { gt?: number | string; gte?: number | string; lt?: number | string; lte?: number | string } | { in: Array<string | number> }
>;

export interface StorageCollection<T = Record<string, unknown>> {
	get(id: string): Promise<T | null>;
	put(id: string, data: T): Promise<void>;
	delete(id: string): Promise<boolean>;
	query(opts?: {
		where?: StorageWhere;
		orderBy?: { field: string; direction?: "asc" | "desc" };
		limit?: number;
		cursor?: string;
	}): Promise<{ items: Array<{ id: string; data: T }>; cursor?: string; hasMore: boolean }>;
	count(where?: StorageWhere): Promise<number>;
}

export interface EntriesAccess {
	get(collection: string, id: string): Promise<Entry | null>;
	list(collection: string, query?: ListQuery): Promise<{ items: Entry[]; total: number; nextCursor?: string }>;
	search(query: string, opts?: { collections?: string[]; limit?: number }): Promise<Array<{ collection: string; id: string; title: string | null }>>;
	/** entries:write. Entries of a customer's collections need `customerId`. */
	create?(collection: string, data: Record<string, unknown>, opts?: { customerId?: string }): Promise<Entry>;
	/** entries:write */
	update?(collection: string, id: string, data: Record<string, unknown>): Promise<Entry>;
	/** entries:write: moves to the trash */
	trash?(collection: string, id: string): Promise<boolean>;
	/** entries:delete: gone for good */
	delete?(collection: string, id: string): Promise<boolean>;
}

export interface SchemaAccess {
	list(): Promise<CollectionDef[]>;
	get(collection: string): Promise<CollectionDef | null>;
}

export interface UsersAccess {
	list(): Promise<Array<{ id: string; email: string; name: string | null; role: number }>>;
	get(id: string): Promise<{ id: string; email: string; name: string | null; role: number } | null>;
}

export interface HttpAccess {
	fetch(url: string, init?: RequestInit): Promise<Response>;
}

export interface CronAccess {
	/**
	 * Schedule a named task: a 5-field cron expression, `@hourly`,
	 * `@daily`, `@weekly`, `@monthly`, or `@every 15m` (s, m, h, d).
	 * Prefix with `@once ` and an ISO time for a one-shot task.
	 */
	schedule(name: string, schedule: string, data?: Record<string, unknown>): Promise<void>;
	cancel(name: string): Promise<boolean>;
	list(): Promise<Array<{ name: string; schedule: string; nextRunAt: string; lastRunAt: string | null }>>;
}

export interface EmailAddress {
	email: string;
	/** What people see instead of the address. */
	name: string;
}

export interface EmailAccess {
	/** `from` must be one of `senders()`; left out, it is the first. */
	send(message: EmailMessage): Promise<void>;
	/** The addresses an admin lets this plugin send from. */
	senders(): Promise<EmailAddress[]>;
}

export interface PluginContext {
	plugin: { id: string; version: string };
	/** Amounts are in `currency`; write them, and dates, in `locale` and `timezone`. */
	workspace: { name: string; currency: string; locale: string; timezone: string };
	log: LogAccess;
	kv: KVAccess;
	settings: SettingsAccess;
	storage: Record<string, StorageCollection>;
	cron: CronAccess;
	entries?: EntriesAccess;
	schema?: SchemaAccess;
	users?: UsersAccess;
	http?: HttpAccess;
	email?: EmailAccess;
}

// ── Definitions ─────────────────────────────────────────────────────────────

/** A native plugin, authored with definePlugin(). Runs in the workspace's isolate. */
export interface PluginDefinition {
	id: string;
	version: string;
	name?: string;
	description?: string;
	author?: string;
	capabilities?: PluginCapability[];
	allowedHosts?: string[];
	storage?: Record<string, StorageCollectionConfig>;
	settings?: Record<string, SettingField>;
	hooks?: PluginHooks;
	routes?: Record<string, RouteEntry>;
	admin?: AdminExtensions;
	schema?: PluginSchema;
	mcp?: McpExtensions;
}

/** The module shape a sandboxed plugin default-exports. */
export interface SandboxedPlugin {
	hooks?: { [H in HookName]?: HookHandler<H> };
	routes?: Record<string, RouteHandler>;
}

export interface NativePlugin {
	kind: "native";
	manifest: PluginManifest;
	hooks: { [H in HookName]?: HookHandler<H> };
	routes: Record<string, RouteHandler>;
}

/** A sandboxed plugin as stored: manifest + bundled ES module source. */
export interface SandboxedBundle {
	kind: "sandboxed";
	manifest: PluginManifest;
	code: string;
}

export type CatalogEntry = (NativePlugin | SandboxedBundle) & {
	/** Install when the workspace is set up. */
	autoInstall?: boolean;
};
