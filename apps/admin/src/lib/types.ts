// The API contract, as docs/api.md describes it.

export type Role = "viewer" | "member" | "manager" | "admin";
export type Scope = "customer" | "child" | "global";
export type FieldType =
	| "text"
	| "longText"
	| "email"
	| "phone"
	| "url"
	| "number"
	| "money"
	| "integer"
	| "boolean"
	| "date"
	| "datetime"
	| "select"
	| "multiSelect"
	| "reference"
	| "json"
	| "file";

/** One file of a `file` field. */
export interface FileRef {
	id: string;
	name: string;
	size: number;
	type: string;
}

export interface Field {
	slug: string;
	label: string;
	type: FieldType;
	required: boolean;
	unique: boolean;
	indexed: boolean;
	searchable: boolean;
	defaultValue: unknown;
	options: string[] | null;
	target: string | null;
	min: number | null;
	max: number | null;
	description: string | null;
	system: boolean;
	/** The plugin that brought it; it can't be deleted while that plugin is installed. */
	plugin: string | null;
	sortOrder: number;
}

export interface Collection {
	slug: string;
	label: string;
	labelSingular: string;
	description: string | null;
	icon: string | null;
	scope: Scope;
	group: string | null;
	titleField: string | null;
	listColumns: string[];
	system: boolean;
	/** The plugin that brought it; it can't be deleted while that plugin is installed. */
	plugin: string | null;
	sortOrder: number;
	layout: CollectionLayout;
	fields: Field[];
}

/** How an entry's page shows a collection. */
export interface CollectionLayout {
	/** Fields shown large at the top of an entry's page. */
	highlights: string[];
	/** Plugin panels ("pluginId/panelId") in order, with where each goes: "hidden", "overview" or a tab (a group). */
	panels: Array<{ key: string; place: string }>;
	/** The date that places entries on their customer's timeline; null: not on it. */
	timelineField: string | null;
	/** What the timeline on an entry's page is made of. Absent: the default for customers, none elsewhere. */
	timeline?: TimelineSource[] | null;
}

/** Entries of one collection on another's timeline. */
export interface TimelineSource {
	collection: string;
	/** From the entry to the page: reference fields, or "customerId" for the customer it belongs to. */
	path: string[];
	date: string;
	/** The date to use while the first is empty. */
	fallback: string | null;
}

export interface EntryAlert {
	pluginId: string;
	title: string;
	description: string | null;
	tone: "info" | "success" | "warning" | "danger";
}

export interface TimelineData {
	items: TimelineItem[];
	more: boolean;
	/** Entries on the timeline that have no date yet; only for a timeline somebody chose. */
	undated: { items: Entry[]; total: number };
}

export interface TimelineItem {
	at: string;
	field: string;
	entry: Entry;
}

export interface Entry {
	id: string;
	collection: string;
	customerId: string | null;
	title: string;
	data: Record<string, unknown>;
	version: number;
	createdBy: string | null;
	createdAt: string;
	updatedAt: string;
	deletedAt: string | null;
	related?: Record<string, { items: Entry[]; total: number }>;
}

export interface EntryRef {
	id: string;
	collection: string;
	customerId: string | null;
	title: string;
	updatedAt: string;
}

export interface EntryList {
	items: Entry[];
	total: number;
	nextCursor?: string | null;
}

export interface User {
	id: string;
	email: string;
	name: string | null;
	role: Role;
	disabled: boolean;
	createdAt: string;
	lastLoginAt: string | null;
}

export interface SignInProvider {
	id: string;
	label: string;
}

export interface SignInMethods {
	workspace: string;
	link: boolean;
	providers: SignInProvider[];
	/** Cloudflare Access does it, so there is nothing to offer. */
	access: boolean;
}

export interface Account {
	user: User;
	providers: SignInProvider[];
}

export interface Sender {
	id: string;
	email: string;
	name: string;
	replyTo: string | null;
	isDefault: boolean;
}

export interface EmailSettings {
	ready: boolean;
	provider: string | null;
	providers: Array<{ id: string; label: string; builtin: boolean }>;
	from: { email: string; name: string } | null;
	senders: Sender[];
	plugins: Array<{ id: string; name: string; senders: string[] }>;
}

export interface Settings {
	name: string;
	timezone: string;
	currency: string;
	locale: string;
	dateFormat: string;
}

export interface PluginPage {
	pluginId: string;
	path: string;
	label: string;
	icon: string | null;
}

export interface PluginWidget {
	pluginId: string;
	id: string;
	title: string;
	size: "third" | "half" | "full";
}

export interface PluginPanel {
	pluginId: string;
	id: string;
	title: string;
	collections: string[];
	/** The group of the collections the plugin brings or extends: a sensible tab for its panels. */
	home: string | null;
}

export interface PluginAction {
	pluginId: string;
	id: string;
	label: string;
	collections: string[];
	icon: string | null;
	confirm: string | null;
	danger: boolean;
}

export interface AppData {
	workspace: { name: string };
	/** People sign in and out through Cloudflare Access. */
	access: boolean;
	user: User;
	settings: Settings;
	email: { ready: boolean; senders: Array<{ id: string; email: string; name: string }> };
	files: { ready: boolean; maxBytes: number };
	collections: Collection[];
	plugins: { pages: PluginPage[]; widgets: PluginWidget[]; panels: PluginPanel[]; actions: PluginAction[]; alerts: Array<{ pluginId: string; collections: string[] }> };
}

export interface Token {
	id: string;
	name: string;
	prefix: string;
	scopes: Array<"read" | "write" | "schema" | "admin">;
	/** An AI assistant somebody connected, rather than a token they made. */
	connection: boolean;
	userId: string;
	createdAt: string;
	expiresAt: string | null;
	lastUsedAt: string | null;
}

export interface Plugin {
	id: string;
	name: string;
	version: string;
	description: string | null;
	author: string | null;
	sandboxed: boolean;
	enabled: boolean;
	capabilities: string[];
	/** Capabilities, plus `host:<name>` and `public:<route>`. */
	access: string[];
	hooks: string[];
	routes: string[];
	/** What AI assistants can do through this plugin, over MCP. */
	tools: Array<{ name: string; description: string; destructive: boolean }>;
	pages: PluginPage[];
	widgets: PluginWidget[];
	panels: PluginPanel[];
	actions: PluginAction[];
	/** Collections whose pages show this plugin's alerts. */
	alerts: string[];
	schema: { collections: string[]; fields: string[] };
	hasSettings: boolean;
	/** A newer version in the catalog, and what more it would reach. */
	update: { version: string; access: string[] } | null;
	installedAt: string;
}

export interface CatalogPlugin {
	id: string;
	name: string;
	version: string;
	description: string | null;
	author: string | null;
	sandboxed: boolean;
	capabilities: string[];
	/** Capabilities, plus `host:<name>` and `public:<route>`. */
	access: string[];
}

export type SettingField =
	| { type: "string"; label: string; description?: string; default?: string; multiline?: boolean }
	| { type: "secret"; label: string; description?: string }
	| { type: "number"; label: string; description?: string; default?: number; min?: number; max?: number }
	| { type: "boolean"; label: string; description?: string; default?: boolean }
	| { type: "select"; label: string; description?: string; default?: string; options: Array<{ value: string; label: string }> };

export interface PluginSettings {
	fields: Record<string, SettingField>;
	values: Record<string, unknown>;
	secretsSet: Record<string, boolean>;
}

export interface PluginEvent {
	eventId: string;
	event: string;
	pluginId: string;
	status: "pending" | "done" | "failed";
	attempts: number;
	nextAttemptAt: string | null;
	lastError: string | null;
	createdAt: string;
	updatedAt: string;
}
