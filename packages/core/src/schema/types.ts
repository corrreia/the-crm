/**
 * Collections and fields. Every collection is a real table with one typed
 * column per field; `scope` says which database holds it.
 */

export const FIELD_TYPES = [
	"text",
	"longText",
	"email",
	"phone",
	"url",
	"number",
	"money",
	"integer",
	"boolean",
	"date",
	"datetime",
	"select",
	"multiSelect",
	"reference",
	"json",
	"file",
] as const;

export type FieldType = (typeof FIELD_TYPES)[number];

export type ColumnType = "TEXT" | "REAL" | "INTEGER" | "JSON";

export const COLUMN_TYPES: Record<FieldType, ColumnType> = {
	text: "TEXT",
	longText: "TEXT",
	email: "TEXT",
	phone: "TEXT",
	url: "TEXT",
	number: "REAL",
	// An amount in the workspace's currency, which the app and plugins format.
	money: "REAL",
	integer: "INTEGER",
	boolean: "INTEGER",
	date: "TEXT",
	datetime: "TEXT",
	select: "TEXT",
	multiSelect: "JSON",
	reference: "TEXT",
	json: "JSON",
	// A list of { id, name, size, type }; the bytes are in the FileStore.
	file: "JSON",
};

/**
 * Field types the directory keeps a copy of, so lists can show, sort and
 * filter them without touching each customer's object. Long or nested
 * values stay only in the customer's object.
 */
export const PROJECTED_TYPES: ReadonlySet<FieldType> = new Set<FieldType>([
	"text",
	"email",
	"phone",
	"url",
	"number",
	"money",
	"integer",
	"boolean",
	"date",
	"datetime",
	"select",
	"multiSelect",
	"reference",
	"file",
]);

export interface FieldDef {
	id: string;
	collectionId: string;
	slug: string;
	label: string;
	type: FieldType;
	columnType: ColumnType;
	required: boolean;
	unique: boolean;
	searchable: boolean;
	indexed: boolean;
	defaultValue: unknown;
	/** select / multiSelect choices */
	options: string[] | null;
	/** reference: the collection it points at */
	target: string | null;
	/** Bounds: value for numbers, length for text. */
	min: number | null;
	max: number | null;
	/** Help text shown under the input. */
	description: string | null;
	sortOrder: number;
	createdAt: string;
	/** Shipped by the-crm; the field can be relabelled but not removed. */
	system: boolean;
	/** The plugin that brought it, while that plugin is installed. */
	plugin: string | null;
}

/**
 * - `customer`: the root collection. Each entry is a customer and owns a
 *   Durable Object. There is exactly one: `customers`.
 * - `child`: entries that belong to one customer and live in its object.
 * - `global`: workspace-wide entries (catalogues) kept in the directory.
 */
export type CollectionScope = "customer" | "child" | "global";

/**
 * How an entry's page shows the collection: which fields stand out at the
 * top, where plugin panels go, and what the page's timeline is made of. Only the app reads it, so changing it is not a
 * schema change.
 */
export interface CollectionLayout {
	/** Fields shown large at the top of an entry's page, in order. */
	highlights: string[];
	/**
	 * Plugin panels ("pluginId/panelId"), in order, and where each goes:
	 * "hidden", or on the customer page "overview" or a tab (a collection group).
	 * Panels not listed keep their default place.
	 */
	panels: Array<{ key: string; place: string }>;
	/** The date field that places entries on their customer's timeline; null keeps them off it. Unset: the first date field. */
	timelineField?: string | null;
	/**
	 * What the timeline on an entry's page is made of, for any collection.
	 * Unset: customers get everything they own, by each collection's
	 * timelineField, and other collections have no timeline.
	 */
	timeline?: TimelineSource[];
}

/** Entries of one collection on another's timeline: how they lead to the page, and when they happened. */
export interface TimelineSource {
	collection: string;
	/** From the entry to the page: reference fields, or "customerId" for the customer an entry belongs to. */
	path: string[];
	/** The date field that places an entry. */
	date: string;
	/** The date field to use while the first is empty. */
	fallback: string | null;
}

/** The step of a timeline path that follows no field: the customer a child entry belongs to. No field can be called this. */
export const BELONGS_TO = "customerId";

export interface CollectionDef {
	id: string;
	slug: string;
	label: string;
	labelSingular: string;
	description: string | null;
	icon: string | null;
	scope: CollectionScope;
	group: string | null;
	titleField: string | null;
	listColumns: string[];
	sortOrder: number;
	system: boolean;
	/** The plugin that brought it, while that plugin is installed. */
	plugin: string | null;
	layout: CollectionLayout;
	createdAt: string;
	updatedAt: string;
	fields: FieldDef[];
}

/** What a customer's object needs to build and validate its tables. */
export interface SchemaSnapshot {
	version: number;
	collections: CollectionDef[];
	/** What was deleted, and at which version: an object that slept through it must not keep the data for a new one of the same name. */
	dropped: Array<{ collection: string; field: string | null; version: number }>;
}

export const CUSTOMERS = "customers";

/** Columns every entry table has, owned by the-crm. */
export const SYSTEM_COLUMNS = ["id", "customer_id", "created_by", "created_at", "updated_at", "deleted_at", "version"] as const;

/** Fields are columns next to the system ones, so they cannot share a name. */
export const RESERVED_FIELD_SLUGS = new Set<string>(SYSTEM_COLUMNS);

export const RESERVED_COLLECTION_SLUGS = new Set<string>(["schema", "search", "settings", "users", "tokens", "plugins", "events", "invites", "app", "auth"]);

/** SQLite in a Durable Object takes 100 columns a table. */
export const MAX_FIELDS = 100 - SYSTEM_COLUMNS.length;

export const SLUG = /^[a-z][a-z0-9_]{0,62}$/;

export function isProjected(field: Pick<FieldDef, "type">): boolean {
	return PROJECTED_TYPES.has(field.type);
}

/** Which collection holds this entry's table: the customer's object or the directory. */
export function livesInCustomer(def: Pick<CollectionDef, "scope">): boolean {
	return def.scope !== "global";
}
