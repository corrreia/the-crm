import { CrmError, one, type Row, type SqlDriver, type SqlValue } from "../db/driver.js";
import { isRecord, nowIso, parseJson, ulid } from "../util.js";
import type { PluginSchema } from "../plugins/types.js";
import type { SeedCollection, SeedField } from "./defaults.js";
import {
	COLUMN_TYPES,
	CUSTOMERS,
	FIELD_TYPES,
	MAX_FIELDS,
	RESERVED_COLLECTION_SLUGS,
	RESERVED_FIELD_SLUGS,
	SLUG,
	type CollectionDef,
	type CollectionLayout,
	type CollectionScope,
	type FieldDef,
	type FieldType,
	type SchemaSnapshot,
	type TimelineSource,
} from "./types.js";
import { isDateField, timelineRoute } from "./timeline.js";

export type CollectionInput = Record<string, unknown>;
export type FieldInput = Record<string, unknown>;

const SCOPES: CollectionScope[] = ["customer", "child", "global"];
const MAX_OPTIONS = 500;
const MAX_TIMELINE_SOURCES = 30;
const PANEL_KEY = /^[a-z0-9][a-z0-9_-]{0,63}\/[a-z0-9][a-z0-9_-]{0,63}$/;

function bad(message: string, path?: string): CrmError {
	return new CrmError("VALIDATION_ERROR", message, 400, path ? { issues: [{ path, message }] } : undefined);
}

function text(value: unknown, path: string, opts: { max?: number; optional?: boolean } = {}): string | null {
	if (value === undefined || value === null || value === "") {
		if (opts.optional) return null;
		throw bad("Required", path);
	}
	if (typeof value !== "string") throw bad("Must be text", path);
	const trimmed = value.trim();
	if (!trimmed && !opts.optional) throw bad("Required", path);
	if (trimmed.length > (opts.max ?? 200)) throw bad(`At most ${opts.max ?? 200} characters`, path);
	return trimmed || null;
}

function flag(value: unknown): boolean {
	return value === true || value === 1;
}

function bound(value: unknown, path: string): number | null {
	if (value === undefined || value === null || value === "") return null;
	const n = Number(value);
	if (!Number.isFinite(n)) throw bad("Must be a number", path);
	return n;
}

/** Files have no value to compare, and their default would be one file held by every entry. */
function assertFileRules(type: FieldType, input: FieldInput): void {
	if (type !== "file") return;
	for (const key of ["unique", "indexed"] as const) if (flag(input[key])) throw bad("Not for files", key);
	if (input.defaultValue !== undefined && input.defaultValue !== null && input.defaultValue !== "") throw bad("Not for files", "defaultValue");
}

/** What `_crm_fields.validation` holds: the type-specific settings of a field. */
interface FieldSettings {
	options?: string[];
	target?: string;
	min?: number;
	max?: number;
}

type Settings = Pick<SeedField, "options" | "target" | "min" | "max">;

/**
 * The workspace's collections and fields. Every change bumps the schema
 * version; customers' objects compare it on each call and rebuild their
 * tables when theirs is older.
 */
const AMOUNT_TYPES: ReadonlySet<FieldType> = new Set<FieldType>(["number", "money"]);

export class SchemaRegistry {
	private cache: CollectionDef[] | null = null;

	constructor(
		private readonly db: SqlDriver,
		private readonly now: () => number = Date.now,
	) {}

	invalidate(): void {
		this.cache = null;
	}

	version(): number {
		return Number(one(this.db, `SELECT value FROM _crm_meta WHERE key = 'schema_version'`)?.value ?? 0);
	}

	private bump(): void {
		this.db.run(
			`INSERT INTO _crm_meta (key, value) VALUES ('schema_version', '1')
			 ON CONFLICT (key) DO UPDATE SET value = CAST(value AS INTEGER) + 1`,
		);
		this.invalidate();
	}

	/** Call after the bump: the deletion belongs to the new version. */
	private recordDrop(collection: string, field = ""): void {
		this.db.run(`INSERT INTO _crm_dropped (collection, field, version) VALUES (?, ?, ?) ON CONFLICT (collection, field) DO UPDATE SET version = excluded.version`, [collection, field, this.version()]);
	}

	snapshot(): SchemaSnapshot {
		return {
			version: this.version(),
			collections: this.list(),
			dropped: this.db.all(`SELECT collection, field, version FROM _crm_dropped`).map((r) => ({ collection: String(r.collection), field: String(r.field) || null, version: Number(r.version) })),
		};
	}

	list(): CollectionDef[] {
		if (!this.cache) {
			const fields = this.db.all(`SELECT * FROM _crm_fields ORDER BY sort_order, created_at`).map(hydrateField);
			this.cache = this.db.all(`SELECT * FROM _crm_collections ORDER BY sort_order, created_at`).map((row) => ({
				...hydrateCollection(row),
				fields: fields.filter((f) => f.collectionId === String(row.id)),
			}));
		}
		return this.cache;
	}

	get(slug: string): CollectionDef | null {
		return this.list().find((c) => c.slug === slug) ?? null;
	}

	require(slug: string): CollectionDef {
		const def = this.get(slug);
		if (!def) throw new CrmError("COLLECTION_NOT_FOUND", `No collection "${slug}"`, 404);
		return def;
	}

	// ── Collections ──

	createCollection(input: CollectionInput, opts: { system?: boolean; sortOrder?: number; plugin?: string } = {}): CollectionDef {
		const slug = text(input.slug, "slug", { max: 60 })!;
		if (!SLUG.test(slug)) throw bad("Use lowercase letters, digits and underscores, starting with a letter", "slug");
		// Indexes are named ix_<collection>__<column>, next to the tables.
		if (slug.includes("__")) throw bad("Use single underscores", "slug");
		if (RESERVED_COLLECTION_SLUGS.has(slug)) throw new CrmError("RESERVED_SLUG", `"${slug}" is reserved`, 400, { issues: [{ path: "slug", message: "Reserved" }] });
		if (this.get(slug)) throw new CrmError("COLLECTION_EXISTS", `A collection "${slug}" exists`, 409, { issues: [{ path: "slug", message: "Taken" }] });
		const scope = (input.scope ?? "child") as CollectionScope;
		if (!SCOPES.includes(scope)) throw bad(`Scope must be one of ${SCOPES.join(", ")}`, "scope");
		if (scope === "customer" && slug !== CUSTOMERS) throw bad("Only the customers collection has customer scope", "scope");
		if (scope !== "customer" && slug === CUSTOMERS) throw bad("The customers collection has customer scope", "scope");
		if (scope === "child" && !this.get(CUSTOMERS)) throw bad("Create the customers collection first", "scope");

		const label = text(input.label, "label")!;
		const now = nowIso(this.now);
		this.db.transaction(() => {
			this.db.run(
				`INSERT INTO _crm_collections (id, slug, label, label_singular, description, icon, scope, title_field, list_columns, grp, sort_order, system, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					ulid(),
					slug,
					label,
					text(input.labelSingular, "labelSingular", { optional: true }) ?? label,
					text(input.description, "description", { max: 1000, optional: true }),
					text(input.icon, "icon", { max: 64, optional: true }),
					scope,
					text(input.titleField, "titleField", { max: 63, optional: true }),
					JSON.stringify(Array.isArray(input.listColumns) ? input.listColumns.filter((c) => typeof c === "string") : []),
					text(input.group, "group", { max: 100, optional: true }),
					opts.sortOrder ?? this.list().length,
					opts.system ? 1 : 0,
					now,
					now,
				],
			);
			if (opts.plugin) this.db.run(`UPDATE _crm_collections SET plugin_id = ? WHERE slug = ?`, [opts.plugin, slug]);
			this.bump();
		});
		return this.require(slug);
	}

	seed(collections: SeedCollection[]): void {
		this.db.transaction(() => {
			// Collections first, so references between them resolve whatever the order.
			for (const [i, seed] of collections.entries()) {
				const { fields: _fields, ...input } = seed;
				this.createCollection(input, { system: seed.scope === "customer", sortOrder: i });
			}
			for (const seed of collections) {
				const def = this.require(seed.slug);
				// The customer's name is all the core relies on; the rest is the workspace's to change.
				for (const [j, field] of seed.fields.entries()) {
					this.insertField(def, field, { sortOrder: j, system: seed.scope === "customer" && field.slug === seed.titleField });
				}
				this.invalidate();
			}
			this.bump();
		});
	}

	updateCollection(slug: string, input: CollectionInput): CollectionDef {
		const def = this.require(slug);
		if (input.scope !== undefined && input.scope !== def.scope) throw bad("A collection's scope cannot change", "scope");
		const sets: Record<string, SqlValue> = {};
		if (input.label !== undefined) sets.label = text(input.label, "label");
		if (input.labelSingular !== undefined) sets.label_singular = text(input.labelSingular, "labelSingular");
		if (input.description !== undefined) sets.description = text(input.description, "description", { max: 1000, optional: true });
		if (input.icon !== undefined) sets.icon = text(input.icon, "icon", { max: 64, optional: true });
		if (input.group !== undefined) sets.grp = text(input.group, "group", { max: 100, optional: true });
		if (input.titleField !== undefined) {
			const title = text(input.titleField, "titleField", { max: 63, optional: true });
			if (title && !def.fields.some((f) => f.slug === title)) throw bad(`No field "${title}"`, "titleField");
			if (def.fields.some((f) => f.slug === title && f.type === "file")) throw bad("A file can't be the title", "titleField");
			sets.title_field = title;
		}
		if (input.listColumns !== undefined) {
			if (!Array.isArray(input.listColumns)) throw bad("listColumns must be a list", "listColumns");
			const known = new Set(def.fields.map((f) => f.slug));
			const columns = input.listColumns.filter((c): c is string => typeof c === "string");
			const unknown = columns.find((c) => !known.has(c));
			if (unknown) throw bad(`No field "${unknown}"`, "listColumns");
			sets.list_columns = JSON.stringify([...new Set(columns)]);
		}
		sets.updated_at = nowIso(this.now);
		const cols = Object.keys(sets);
		this.db.transaction(() => {
			this.db.run(`UPDATE _crm_collections SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`, [...cols.map((c) => sets[c]!), def.id]);
			this.bump();
		});
		return this.require(slug);
	}

	/**
	 * Replace how entry pages show a collection. Customers' objects never
	 * read it, so unlike other changes it leaves the schema version alone.
	 */
	setLayout(slug: string, input: unknown): CollectionDef {
		const def = this.require(slug);
		if (!isRecord(input)) throw bad("layout must be an object", "layout");
		const known = new Map(def.fields.map((f) => [f.slug, f]));
		const layout: CollectionLayout = { highlights: [], panels: [] };

		if (input.highlights !== undefined) {
			if (!Array.isArray(input.highlights) || input.highlights.length > 6) throw bad("At most 6 highlighted fields", "layout.highlights");
			for (const h of input.highlights) {
				if (typeof h !== "string" || !known.has(h)) throw bad(`No field "${String(h)}"`, "layout.highlights");
			}
			layout.highlights = [...new Set(input.highlights as string[])];
		}
		if (input.panels !== undefined) {
			if (!Array.isArray(input.panels) || input.panels.length > 50) throw bad("At most 50 panels", "layout.panels");
			const seen = new Set<string>();
			for (const p of input.panels) {
				if (!isRecord(p) || typeof p.key !== "string" || !PANEL_KEY.test(p.key)) throw bad("Each panel needs a key: plugin/panel", "layout.panels");
				const place = text(p.place, "layout.panels.place", { max: 100 })!;
				if (!seen.has(p.key)) layout.panels.push({ key: p.key, place });
				seen.add(p.key);
			}
		}
		if (input.timelineField !== undefined) {
			const tf = input.timelineField;
			if (tf !== null && (typeof tf !== "string" || !["date", "datetime"].includes(known.get(tf)?.type ?? ""))) {
				throw bad("The timeline needs a date or date and time field", "layout.timelineField");
			}
			layout.timelineField = tf;
		}
		// Left out it stays, so an app that knows nothing of it can't wipe it; null goes back to the default.
		if (input.timeline === undefined) {
			if (def.layout.timeline) layout.timeline = def.layout.timeline;
		} else if (input.timeline !== null) layout.timeline = this.timelineSources(def, input.timeline);
		this.db.run(`UPDATE _crm_collections SET layout = ?, updated_at = ? WHERE id = ?`, [JSON.stringify(layout), nowIso(this.now), def.id]);
		this.invalidate();
		return this.require(slug);
	}

	private timelineSources(def: CollectionDef, input: unknown): TimelineSource[] {
		const path = "layout.timeline";
		if (!Array.isArray(input) || input.length > MAX_TIMELINE_SOURCES) throw bad(`At most ${MAX_TIMELINE_SOURCES} collections on a timeline`, path);
		const seen = new Set<string>();
		return input.map((raw) => {
			const from = isRecord(raw) && typeof raw.collection === "string" ? this.get(raw.collection) : null;
			if (!isRecord(raw) || !from) throw bad("Each needs a collection that exists", path);
			if (seen.has(from.slug)) throw bad(`${from.label} is on the timeline twice`, path);
			seen.add(from.slug);
			const steps = Array.isArray(raw.path) ? raw.path.map(String) : [];
			if (!timelineRoute((s) => this.get(s), def.slug, { collection: from.slug, path: steps })) throw bad(`That path does not lead from ${from.label} to ${def.label}`, path);
			const { date, fallback = null } = raw;
			if (!isDateField(from, date) || (fallback !== null && !isDateField(from, fallback))) throw bad(`${from.label} needs a date or date and time field`, path);
			return { collection: from.slug, path: steps, date, fallback: fallback === date ? null : fallback };
		});
	}

	deleteCollection(slug: string): void {
		const def = this.require(slug);
		if (def.slug === CUSTOMERS) throw new CrmError("FORBIDDEN", "The customers collection cannot be deleted", 403);
		this.assertNotPluginOwned(def);
		const referrer = this.list().find((c) => c.slug !== slug && c.fields.some((f) => f.type === "reference" && f.target === slug));
		if (referrer) throw new CrmError("IN_USE", `${referrer.label} has a field that points at ${def.label}`, 409);
		this.db.transaction(() => {
			this.db.run(`DELETE FROM _crm_collections WHERE id = ?`, [def.id]);
			this.db.run(`DELETE FROM _crm_search WHERE collection = ?`, [slug]);
			this.db.run(`DELETE FROM _crm_search_rows WHERE collection = ?`, [slug]);
			this.bump();
			this.recordDrop(slug);
		});
	}

	/** A plugin's collection, or one a plugin added fields to, stays while the plugin is installed. */
	assertNotPluginOwned(def: CollectionDef): void {
		const owner = def.plugin ?? def.fields.find((f) => f.plugin)?.plugin;
		if (owner) throw pluginOwned(owner, `${def.label} or one of its fields`);
	}

	reorderCollections(slugs: unknown): void {
		if (!Array.isArray(slugs)) throw bad("slugs must be a list", "slugs");
		this.db.transaction(() => {
			slugs.forEach((slug, i) => {
				if (typeof slug === "string") this.db.run(`UPDATE _crm_collections SET sort_order = ? WHERE slug = ?`, [i, slug]);
			});
			this.bump();
		});
	}

	// ── Fields ──

	addField(collectionSlug: string, input: FieldInput, opts: { plugin?: string } = {}): FieldDef {
		const def = this.require(collectionSlug);
		const slug = text(input.slug, "slug", { max: 63 })!;
		if (!SLUG.test(slug)) throw bad("Use lowercase letters, digits and underscores, starting with a letter", "slug");
		if (RESERVED_FIELD_SLUGS.has(slug)) throw new CrmError("RESERVED_SLUG", `"${slug}" is reserved`, 400, { issues: [{ path: "slug", message: "Reserved" }] });
		if (def.fields.some((f) => f.slug === slug)) throw new CrmError("FIELD_EXISTS", `A field "${slug}" exists`, 409, { issues: [{ path: "slug", message: "Taken" }] });
		if (def.fields.length >= MAX_FIELDS) throw new CrmError("TOO_MANY_FIELDS", `A collection can have ${MAX_FIELDS} fields`, 400);
		const type = fieldType(input.type);
		assertFileRules(type, input);
		this.db.transaction(() => {
			this.insertField(def, {
				slug,
				label: text(input.label, "label")!,
				type,
				required: flag(input.required),
				unique: flag(input.unique),
				searchable: flag(input.searchable),
				indexed: flag(input.indexed),
				defaultValue: input.defaultValue === "" ? undefined : input.defaultValue,
				description: text(input.description, "description", { max: 500, optional: true }) ?? undefined,
				...this.settings(type, input),
			}, { plugin: opts.plugin });
			this.bump();
		});
		return this.requireField(collectionSlug, slug);
	}

	private insertField(def: CollectionDef, field: SeedField, opts: { sortOrder?: number; system?: boolean; plugin?: string } = {}): void {
		const settings: FieldSettings = {};
		if (field.options?.length) settings.options = field.options;
		if (field.target) {
			if (!this.get(field.target)) throw bad(`No collection "${field.target}"`, "target");
			settings.target = field.target;
		}
		if (typeof field.min === "number") settings.min = field.min;
		if (typeof field.max === "number") settings.max = field.max;
		this.db.run(
			`INSERT INTO _crm_fields (id, collection_id, slug, label, type, required, is_unique, searchable, indexed, default_value,
			 validation, description, sort_order, system, created_at, plugin_id)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			[
				ulid(),
				def.id,
				field.slug,
				field.label,
				field.type,
				field.required ? 1 : 0,
				field.unique ? 1 : 0,
				field.searchable ? 1 : 0,
				field.indexed || field.unique ? 1 : 0,
				field.defaultValue === undefined || field.defaultValue === null ? null : JSON.stringify(field.defaultValue),
				Object.keys(settings).length ? JSON.stringify(settings) : null,
				field.description ?? null,
				opts.sortOrder ?? def.fields.length,
				opts.system ? 1 : 0,
				nowIso(this.now),
				opts.plugin ?? null,
			],
		);
		this.invalidate();
	}

	/** Options, target and bounds from user input, checked for the field's type. */
	private settings(type: FieldType, input: FieldInput, current?: FieldDef): Settings {
		const out: Settings = {};
		if (type === "file") return out;
		if (type === "select" || type === "multiSelect") {
			const options = input.options === undefined ? (current?.options ?? []) : input.options;
			if (!Array.isArray(options)) throw bad("options must be a list", "options");
			const clean = [...new Set(options.filter((o): o is string => typeof o === "string").map((o) => o.trim()).filter(Boolean))];
			if (!clean.length) throw bad("Add at least one option", "options");
			if (clean.length > MAX_OPTIONS) throw bad(`At most ${MAX_OPTIONS} options`, "options");
			out.options = clean;
		}
		if (type === "reference") {
			const target = input.target === undefined ? current?.target : input.target;
			if (typeof target !== "string" || !this.get(target)) throw bad("Pick the collection this field points at", "target");
			out.target = target;
		}
		const min = input.min === undefined ? (current?.min ?? null) : bound(input.min, "min");
		const max = input.max === undefined ? (current?.max ?? null) : bound(input.max, "max");
		if (min !== null && max !== null && min > max) throw bad("Minimum is above maximum", "min");
		if (min !== null) out.min = min;
		if (max !== null) out.max = max;
		return out;
	}

	requireField(collectionSlug: string, fieldSlug: string): FieldDef {
		const field = this.require(collectionSlug).fields.find((f) => f.slug === fieldSlug);
		if (!field) throw new CrmError("NOT_FOUND", `No field "${fieldSlug}"`, 404);
		return field;
	}

	updateField(collectionSlug: string, fieldSlug: string, input: FieldInput): FieldDef {
		const field = this.requireField(collectionSlug, fieldSlug);
		// Number and money share a column and its rules, so a workspace can turn plain amounts into money and back.
		const retype = input.type !== undefined && input.type !== field.type && AMOUNT_TYPES.has(field.type) && AMOUNT_TYPES.has(input.type as FieldType);
		if (input.type !== undefined && input.type !== field.type && !retype) {
			throw new CrmError("FIELD_TYPE_CHANGE", "A field's type cannot change; add a new field instead", 409, { issues: [{ path: "type", message: "Cannot change" }] });
		}
		if (input.target !== undefined && input.target !== field.target) {
			throw new CrmError("FIELD_TYPE_CHANGE", "A reference cannot point somewhere else; add a new field instead", 409, {
				issues: [{ path: "target", message: "Cannot change" }],
			});
		}
		assertFileRules(field.type, input);
		const sets: Record<string, SqlValue> = {};
		if (retype) sets.type = input.type as FieldType;
		if (input.label !== undefined) sets.label = text(input.label, "label");
		if (input.required !== undefined) sets.required = flag(input.required) ? 1 : 0;
		if (input.unique !== undefined) sets.is_unique = flag(input.unique) ? 1 : 0;
		if (input.searchable !== undefined) sets.searchable = flag(input.searchable) ? 1 : 0;
		if (input.indexed !== undefined || input.unique !== undefined) {
			const unique = input.unique === undefined ? field.unique : flag(input.unique);
			const indexed = input.indexed === undefined ? field.indexed : flag(input.indexed);
			sets.indexed = indexed || unique ? 1 : 0;
		}
		if (input.defaultValue !== undefined) {
			sets.default_value = input.defaultValue === null || input.defaultValue === "" ? null : JSON.stringify(input.defaultValue);
		}
		if (input.description !== undefined) sets.description = text(input.description, "description", { max: 500, optional: true });
		if (input.options !== undefined || input.min !== undefined || input.max !== undefined) {
			const settings: FieldSettings = { ...this.settings(field.type, input, field) };
			sets.validation = Object.keys(settings).length ? JSON.stringify(settings) : null;
		}
		const cols = Object.keys(sets);
		if (cols.length) {
			this.db.transaction(() => {
				this.db.run(`UPDATE _crm_fields SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`, [...cols.map((c) => sets[c]!), field.id]);
				this.bump();
			});
		}
		return this.requireField(collectionSlug, fieldSlug);
	}

	deleteField(collectionSlug: string, fieldSlug: string): void {
		const def = this.require(collectionSlug);
		const field = this.requireField(collectionSlug, fieldSlug);
		if (field.system) throw new CrmError("FORBIDDEN", "Built-in fields cannot be deleted", 403);
		if (field.plugin) throw pluginOwned(field.plugin, field.label);
		this.db.transaction(() => {
			this.db.run(`DELETE FROM _crm_fields WHERE id = ?`, [field.id]);
			const sets: string[] = [];
			const params: SqlValue[] = [];
			if (def.titleField === fieldSlug) sets.push("title_field = NULL");
			if (def.listColumns.includes(fieldSlug)) {
				sets.push("list_columns = ?");
				params.push(JSON.stringify(def.listColumns.filter((c) => c !== fieldSlug)));
			}
			if (sets.length) this.db.run(`UPDATE _crm_collections SET ${sets.join(", ")} WHERE id = ?`, [...params, def.id]);
			this.bump();
			this.recordDrop(collectionSlug, fieldSlug);
		});
	}

	// ── Plugins ──

	/**
	 * Create what a plugin's manifest declares and is not there yet. Anything
	 * already there with the same slug must be the plugin's own, from an
	 * earlier install; a clash with the workspace's schema fails the install.
	 * Given the manifest it upgrades from, a field the plugin changed is
	 * updated with the workspace's own rules (only number and money retype).
	 */
	applyPluginSchema(pluginId: string, schema: PluginSchema, previous?: PluginSchema): void {
		const clash = (what: string) => new CrmError("SCHEMA_CONFLICT", `${what} already exists and is not ${pluginId}'s`, 409);
		this.db.transaction(() => {
			const collections = schema.collections ?? [];
			for (const seed of collections) {
				const existing = this.get(seed.slug);
				if (existing && existing.plugin !== pluginId) throw clash(`A collection "${seed.slug}"`);
				if (existing) continue;
				if (seed.scope !== "child" && seed.scope !== "global") throw bad("Plugin collections are child or global", "scope");
				const { fields: _fields, ...input } = seed;
				this.createCollection(input, { plugin: pluginId });
			}
			const add = (collection: string, fields: SeedField[]) => {
				const def = this.get(collection);
				if (!def) throw new CrmError("SCHEMA_CONFLICT", `${pluginId} adds fields to "${collection}", which does not exist`, 409);
				for (const field of fields) {
					const current = def.fields.find((f) => f.slug === field.slug);
					if (current && current.plugin !== pluginId) throw clash(`A field "${collection}.${field.slug}"`);
					if (!current) this.addField(collection, { ...field }, { plugin: pluginId });
					else if (previous) {
						const before = previousField(previous, collection, field.slug);
						const changes = before ? fieldChanges(before, field) : {};
						if (Object.keys(changes).length) this.updateField(collection, field.slug, changes);
					}
				}
			};
			for (const seed of collections) add(seed.slug, seed.fields ?? []);
			for (const [collection, fields] of Object.entries(schema.fields ?? {})) add(collection, fields);
		});
	}

	/** On uninstall: what the plugin brought stays, with its data, as the workspace's own. */
	releasePlugin(pluginId: string): void {
		this.db.run(`UPDATE _crm_collections SET plugin_id = NULL WHERE plugin_id = ?`, [pluginId]);
		this.db.run(`UPDATE _crm_fields SET plugin_id = NULL WHERE plugin_id = ?`, [pluginId]);
		this.invalidate();
	}

	reorderFields(collectionSlug: string, fieldSlugs: unknown): void {
		const def = this.require(collectionSlug);
		if (!Array.isArray(fieldSlugs)) throw bad("slugs must be a list", "slugs");
		const known = new Set(def.fields.map((f) => f.slug));
		if (fieldSlugs.length !== known.size || fieldSlugs.some((s) => typeof s !== "string" || !known.has(s))) {
			throw new CrmError("REORDER_MISMATCH", "slugs must name each of this collection's fields once", 400);
		}
		this.db.transaction(() => {
			fieldSlugs.forEach((slug, i) => {
				this.db.run(`UPDATE _crm_fields SET sort_order = ? WHERE collection_id = ? AND slug = ?`, [i, def.id, slug as string]);
			});
			this.bump();
		});
	}
}

function previousField(schema: PluginSchema, collection: string, slug: string): SeedField | undefined {
	const fields = [...(schema.collections?.find((c) => c.slug === collection)?.fields ?? []), ...(schema.fields?.[collection] ?? [])];
	return fields.find((f) => f.slug === slug);
}

const UPGRADABLE = ["label", "type", "target", "required", "unique", "searchable", "indexed", "defaultValue", "options", "min", "max", "description"] as const;

/**
 * Only what the plugin's author changed between versions: a workspace's own
 * edits to anything the new manifest leaves as it was are kept.
 */
function fieldChanges(before: SeedField, after: SeedField): FieldInput {
	const changes: FieldInput = {};
	for (const key of UPGRADABLE) {
		if (JSON.stringify(before[key]) === JSON.stringify(after[key])) continue;
		const value = after[key];
		if (value !== undefined) changes[key] = value;
		else if (key === "defaultValue") changes[key] = null;
		else if (key === "description") changes[key] = "";
		else if (key === "required" || key === "unique" || key === "searchable" || key === "indexed") changes[key] = false;
	}
	return changes;
}

function pluginOwned(pluginId: string, what: string): CrmError {
	return new CrmError("PLUGIN_OWNED", `${what} came with the ${pluginId} plugin; uninstall it first`, 409);
}

function fieldType(value: unknown): FieldType {
	if (typeof value !== "string" || !FIELD_TYPES.includes(value as FieldType)) {
		throw new CrmError("UNSUPPORTED_FIELD_TYPE", `Field type must be one of ${FIELD_TYPES.join(", ")}`, 400, {
			issues: [{ path: "type", message: "Unsupported field type" }],
		});
	}
	return value as FieldType;
}

function hydrateCollection(row: Row): Omit<CollectionDef, "fields"> {
	return {
		id: String(row.id),
		slug: String(row.slug),
		label: String(row.label),
		labelSingular: String(row.label_singular),
		description: row.description == null ? null : String(row.description),
		icon: row.icon == null ? null : String(row.icon),
		scope: String(row.scope) as CollectionScope,
		group: row.grp == null ? null : String(row.grp),
		titleField: row.title_field == null ? null : String(row.title_field),
		listColumns: parseJson<string[]>(row.list_columns, []),
		sortOrder: Number(row.sort_order),
		system: Number(row.system) === 1,
		plugin: row.plugin_id == null ? null : String(row.plugin_id),
		layout: { highlights: [], panels: [], ...parseJson<Partial<CollectionLayout>>(row.layout, {}) },
		createdAt: String(row.created_at),
		updatedAt: String(row.updated_at),
	};
}

function hydrateField(row: Row): FieldDef {
	const type = String(row.type) as FieldType;
	const settings = parseJson<FieldSettings>(row.validation, {});
	return {
		id: String(row.id),
		collectionId: String(row.collection_id),
		slug: String(row.slug),
		label: String(row.label),
		type,
		columnType: COLUMN_TYPES[type] ?? "TEXT",
		required: Number(row.required) === 1,
		unique: Number(row.is_unique) === 1,
		searchable: Number(row.searchable) === 1,
		indexed: Number(row.indexed) === 1,
		defaultValue: row.default_value == null ? null : parseJson<unknown>(row.default_value, null),
		options: Array.isArray(settings.options) ? settings.options : null,
		target: typeof settings.target === "string" ? settings.target : null,
		min: typeof settings.min === "number" ? settings.min : null,
		max: typeof settings.max === "number" ? settings.max : null,
		description: row.description == null ? null : String(row.description),
		sortOrder: Number(row.sort_order),
		createdAt: String(row.created_at),
		system: Number(row.system) === 1,
		plugin: row.plugin_id == null ? null : String(row.plugin_id),
	};
}
