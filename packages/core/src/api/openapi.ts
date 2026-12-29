import { ROLE_NAMES, TOKEN_SCOPES, type Permission } from "../auth/auth.js";
import type { JsonSchema } from "../json-schema.js";
import { FIELD_TYPES, type CollectionDef, type FieldDef } from "../schema/types.js";
import type { WorkspaceRuntime } from "../workspace/runtime.js";

// ── Fields as JSON Schema ──

function baseSchema(field: FieldDef): JsonSchema {
	switch (field.type) {
		case "text":
		case "longText":
		case "phone":
			return { type: "string" };
		case "email":
			return { type: "string", format: "email" };
		case "url":
			return { type: "string", format: "uri" };
		case "number":
		case "money":
			return { type: "number" };
		case "integer":
			return { type: "integer" };
		case "boolean":
			return { type: "boolean" };
		case "date":
			return { type: "string", format: "date" };
		case "datetime":
			return { type: "string", format: "date-time" };
		case "select":
			return { type: "string" };
		case "multiSelect":
			return { type: "array", items: { type: "string" } };
		case "reference":
			return { type: "string" };
		case "json":
			return {};
		case "file":
			return { type: "array", items: { type: "object", properties: { id: { type: "string" }, name: { type: "string" }, size: { type: "integer" }, type: { type: "string" } }, required: ["id"] } };
	}
}

function describe(field: FieldDef): string {
	return [
		field.label,
		field.description,
		field.type === "money" && "An amount in the workspace's currency.",
		field.type === "reference" && field.target && `The id of an entry of ${field.target}.`,
		field.type === "file" && "Files, each by the id its upload gave; the ones left out are deleted.",
		field.unique && "Unique.",
	]
		.filter(Boolean)
		.map((s) => String(s).replace(/([^.!?])$/, "$1."))
		.join(" ");
}

function nullable(schema: JsonSchema): JsonSchema {
	if (typeof schema.type !== "string") return schema;
	return { ...schema, type: [schema.type, "null"], ...(Array.isArray(schema.enum) && { enum: [...schema.enum, null] }) };
}

/** What a caller may write to a field. */
function inputField(field: FieldDef): JsonSchema {
	const schema: JsonSchema = { ...baseSchema(field), description: describe(field) };
	if (field.options?.length) {
		if (field.type === "select") schema.enum = field.options;
		if (field.type === "multiSelect") schema.items = { type: "string", enum: field.options };
	}
	const [min, max] = schema.type === "string" ? ["minLength", "maxLength"] : ["minimum", "maximum"];
	if (field.min !== null) schema[min!] = field.min;
	if (field.max !== null) schema[max!] = field.max;
	if (field.defaultValue !== null) schema.default = field.defaultValue;
	return field.required ? schema : nullable(schema);
}

export function inputSchema(def: CollectionDef, mode: "create" | "update"): JsonSchema {
	const required = mode === "create" ? def.fields.filter((f) => f.required && f.defaultValue === null).map((f) => f.slug) : [];
	return {
		type: "object",
		properties: Object.fromEntries(def.fields.map((f) => [f.slug, inputField(f)])),
		...(required.length && { required }),
		additionalProperties: false,
	};
}

/**
 * What a field reads back as. Looser than what may be written: entries keep
 * what they had when an option, a bound or "required" was set later.
 */
function outputSchema(def: CollectionDef): JsonSchema {
	return {
		type: "object",
		properties: Object.fromEntries(
			def.fields.map((f) => {
				const options = f.options?.length ? ` One of: ${f.options.join(", ")}.` : "";
				return [f.slug, { ...nullable(baseSchema(f)), description: describe(f) + options }];
			}),
		),
		required: def.fields.map((f) => f.slug),
	};
}

// ── The document ──

type Json = Record<string, unknown>;
const ref = (name: string): Json => ({ $ref: `#/components/schemas/${name}` });
const str: Json = { type: "string" };
const bool: Json = { type: "boolean" };
const time: Json = { type: "string", format: "date-time" };
const orNull = (schema: Json): Json => (typeof schema.type === "string" ? { ...schema, type: [schema.type, "null"] } : { anyOf: [schema, { type: "null" }] });
const list = (items: Json): Json => ({ type: "array", items });
const strings = list(str);
/** An object whose keys are all required, except those ending in "?". */
function object(shape: Record<string, Json>, extra: Json = {}): Json {
	const properties: Json = {};
	const required: string[] = [];
	for (const [key, schema] of Object.entries(shape)) {
		const name = key.replace(/\?$/, "");
		properties[name] = schema;
		if (name === key) required.push(name);
	}
	return { type: "object", properties, ...(required.length && { required }), ...extra };
}
const items = (schema: Json) => object({ items: list(schema) });
const deleted = object({ deleted: { type: "boolean", const: true } });
const done = object({ ok: { type: "boolean", const: true } });

interface Operation {
	id: string;
	tag: string;
	summary: string;
	description?: string;
	/** Absent: any signed-in person. "none": no session needed. */
	needs?: Permission | "none";
	query?: Record<string, Json>;
	body?: Json;
	/** Also accepts HTML form posts. */
	form?: boolean;
	data: Json;
	status?: number;
	/** The request body is a file's bytes. */
	upload?: boolean;
	/** Answers with a file's bytes, not JSON. */
	download?: boolean;
}

const LIST_QUERY: Record<string, Json> = {
	q: { ...str, description: "Full-text search" },
	filter: { ...str, description: 'Conditions on indexed fields, as JSON: {"state":{"in":["issued","overdue"]},"total":{"gte":100}}' },
	order: { ...str, enum: ["asc", "desc"] },
	limit: { type: "integer", minimum: 1, maximum: 100, default: 50 },
	cursor: { ...str, description: "nextCursor of the page before" },
	trash: { ...str, enum: ["1"], description: "List the trash instead" },
};

const FIELD_INPUT: Record<string, Json> = {
	"label?": str,
	"required?": bool,
	"unique?": bool,
	"indexed?": bool,
	"searchable?": bool,
	"defaultValue?": {},
	"options?": strings,
	"min?": orNull({ type: "number" }),
	"max?": orNull({ type: "number" }),
	"description?": orNull(str),
};
const COLLECTION_INPUT: Record<string, Json> = { "description?": orNull(str), "icon?": orNull(str), "group?": orNull(str) };

function sharedSchemas(): Record<string, Json> {
	const role = { ...str, enum: Object.values(ROLE_NAMES) };
	const panel = { pluginId: str, id: str, title: str, collections: strings };
	const page = object({ pluginId: str, path: str, label: str, icon: orNull(str) });
	const widget = object({ pluginId: str, id: str, title: str, size: { ...str, enum: ["third", "half", "full"] } });
	const action = object({ pluginId: str, id: str, label: str, collections: strings, icon: orNull(str), confirm: orNull(str), danger: bool });
	const plugin = { id: str, name: str, version: str, description: orNull(str), author: orNull(str), sandboxed: bool, capabilities: strings };
	return {
		Sender: object({ id: str, email: str, name: str, replyTo: orNull(str), isDefault: bool }),
		EmailSettings: object({
			ready: bool,
			provider: orNull(str),
			providers: list(object({ id: str, label: str, builtin: bool })),
			from: orNull(object({ email: str, name: str })),
			senders: list(ref("Sender")),
			plugins: list(object({ id: str, name: str, senders: strings })),
		}),
		Error: object({ success: { type: "boolean", const: false }, error: object({ code: str, message: str, "details?": {} }) }),
		EntryRef: object({ id: str, collection: str, customerId: orNull(str), title: str, updatedAt: time }),
		Entry: object({
			id: str,
			collection: str,
			customerId: orNull(str),
			title: str,
			data: { type: "object", additionalProperties: true },
			version: { type: "integer", description: "Increases on every save" },
			createdBy: orNull(str),
			createdAt: time,
			updatedAt: time,
			deletedAt: orNull(time),
		}),
		Field: object({
			slug: str,
			label: str,
			type: { ...str, enum: [...FIELD_TYPES] },
			required: bool,
			unique: bool,
			indexed: bool,
			searchable: bool,
			defaultValue: {},
			options: orNull(strings),
			target: orNull(str),
			min: orNull({ type: "number" }),
			max: orNull({ type: "number" }),
			description: orNull(str),
			system: bool,
			plugin: orNull(str),
			sortOrder: { type: "number" },
		}),
		Layout: object({ highlights: strings, panels: list(object({ key: str, place: str })), "timelineField?": orNull(str), "timeline?": orNull(list(object({ collection: str, path: strings, date: str, "fallback?": orNull(str) }))) }),
		Collection: object({
			slug: str,
			label: str,
			labelSingular: str,
			description: orNull(str),
			icon: orNull(str),
			scope: { ...str, enum: ["customer", "child", "global"] },
			group: orNull(str),
			titleField: orNull(str),
			listColumns: strings,
			system: bool,
			plugin: orNull(str),
			sortOrder: { type: "number" },
			layout: ref("Layout"),
			fields: list(ref("Field")),
		}),
		User: object({ id: str, email: str, name: orNull(str), role, disabled: bool, createdAt: time, lastLoginAt: orNull(time) }),
		Token: object({
			id: str,
			name: str,
			prefix: str,
			scopes: list({ ...str, enum: [...TOKEN_SCOPES] }),
			connection: { ...bool, description: "Made by an assistant with OAuth" },
			userId: str,
			createdAt: time,
			expiresAt: orNull(time),
			lastUsedAt: orNull(time),
		}),
		Settings: object({ name: str, timezone: str, currency: str, locale: str, dateFormat: str }),
		PluginPage: page,
		PluginWidget: widget,
		PluginAction: action,
		CatalogPlugin: object(plugin),
		Plugin: object({
			...plugin,
			enabled: bool,
			hooks: strings,
			routes: strings,
			tools: list(object({ name: str, description: str, destructive: bool })),
			pages: list(ref("PluginPage")),
			widgets: list(ref("PluginWidget")),
			panels: list(object(panel)),
			actions: list(ref("PluginAction")),
			alerts: strings,
			schema: object({ collections: strings, fields: strings }),
			hasSettings: bool,
			update: orNull(object({ version: str, access: strings })),
			installedAt: time,
		}),
		PluginSettings: object({
			fields: { type: "object", additionalProperties: true },
			values: { type: "object", additionalProperties: true },
			secretsSet: { type: "object", additionalProperties: bool },
		}),
		Delivery: object({
			eventId: str,
			event: str,
			pluginId: str,
			status: { ...str, enum: ["pending", "done", "failed"] },
			attempts: { type: "integer" },
			nextAttemptAt: time,
			lastError: orNull(str),
			createdAt: time,
			updatedAt: time,
		}),
	};
}

/**
 * The API of one workspace as OpenAPI 3.1. Collections are the workspace's own,
 * so each gets its own paths with its real fields, plugins' included.
 * docs/api.md says the same for people; a test holds the two together.
 */
export function openApiDocument(rt: WorkspaceRuntime, origin: string): Json {
	const paths: Record<string, Json> = {};
	const schemas = sharedSchemas();
	const tags = new Map<string, string>();

	const add = (method: string, path: string, op: Operation) => {
		if (!tags.has(op.tag)) tags.set(op.tag, op.tag);
		const parameters = [
			...[...path.matchAll(/\{(\w+)\}/g)].map((m) => ({ name: m[1], in: "path", required: true, schema: str })),
			...Object.entries(op.query ?? {}).map(([name, { description, ...schema }]) => ({ name, in: "query", ...(description ? { description } : {}), schema })),
		];
		const needs = op.needs && op.needs !== "none" ? `Needs \`${op.needs}\`.` : "";
		(paths[path] ??= {})[method] = {
			operationId: op.id,
			tags: [op.tag],
			summary: op.summary,
			...((op.description || needs) && { description: [op.description, needs].filter(Boolean).join(" ") }),
			...(op.needs === "none" && { security: [] }),
			...(parameters.length && { parameters }),
			...(op.upload && { requestBody: { required: true, content: { "*/*": { schema: { type: "string", format: "binary" } } } } }),
			...(op.body && {
				requestBody: {
					required: true,
					content: { "application/json": { schema: op.body }, ...(op.form && { "application/x-www-form-urlencoded": { schema: op.body } }) },
				},
			}),
			responses: {
				[op.status ?? 200]: {
					description: "Done",
					content: op.download ? { "*/*": { schema: { type: "string", format: "binary" } } } : { "application/json": { schema: object({ success: { type: "boolean", const: true }, data: op.data }) } },
				},
				default: { $ref: "#/components/responses/Error" },
			},
		};
	};

	// ── Entries: one set of paths per collection ──
	const collections = rt.schema.list();
	for (const def of collections) {
		const { slug, label: tag, labelSingular } = def;
		// Slugs are lower case, so these names cannot clash with the shared ones or each other.
		const entry = `${slug}_Entry`;
		const single = labelSingular.toLowerCase();
		const child = def.scope === "child";
		schemas[entry] = {
			allOf: [ref("Entry"), { type: "object", properties: { collection: { const: slug }, data: outputSchema(def), ...(child && { customerId: str }) } }],
		};
		schemas[`${slug}_Create`] = inputSchema(def, "create");
		schemas[`${slug}_Update`] = inputSchema(def, "update");
		tags.set(tag, def.description ?? tag);
		const one = `/entries/${slug}/{id}`;
		const sortable = ["createdAt", "updatedAt", ...def.fields.filter((f) => f.indexed).map((f) => f.slug)];
		add("get", `/entries/${slug}`, {
			id: `${slug}_list`,
			tag,
			summary: `List ${tag.toLowerCase()}`,
			needs: "entries:read",
			query: { ...(child && { customer: { ...str, description: "Only this customer's" } }), ...LIST_QUERY, sort: { ...str, enum: sortable } },
			data: object({ items: list(ref(entry)), total: { type: "integer" }, "nextCursor?": str }),
		});
		add("post", `/entries/${slug}`, {
			id: `${slug}_create`,
			tag,
			summary: `Create a ${single}`,
			needs: "entries:write",
			body: object({ data: ref(`${slug}_Create`), ...(child && { customerId: { ...str, description: "The customer it belongs to" } }) }),
			data: ref(entry),
			status: 201,
		});
		add("get", one, {
			id: `${slug}_get`,
			tag,
			summary: `Read a ${single}`,
			needs: "entries:read",
			...(def.scope !== "global" && { query: { include: { ...str, enum: ["related"], description: child ? "Also its customer" : "Also the first page of everything the customer has" } } }),
			data: {
				allOf: [
					ref(entry),
					{ type: "object", properties: { related: { type: "object", additionalProperties: object({ items: list(ref("Entry")), total: { type: "integer" } }) } } },
				],
			},
		});
		add("patch", one, {
			id: `${slug}_update`,
			tag,
			summary: `Change a ${single}`,
			description: "Only the fields given change. With `version`, fails with 409 CONFLICT if the entry changed since.",
			needs: "entries:write",
			body: object({ "data?": ref(`${slug}_Update`), "version?": { type: "integer" }, ...(child && { "customerId?": { ...str, description: "Move it to this customer" } }) }),
			data: ref(entry),
		});
		add("delete", one, {
			id: `${slug}_delete`,
			tag,
			summary: `Move a ${single} to the trash`,
			description: "`permanent=1` deletes it for good and needs `entries:delete`.",
			needs: "entries:write",
			query: { permanent: { ...str, enum: ["1"] } },
			data: deleted,
		});
		add("post", `${one}/restore`, { id: `${slug}_restore`, tag, summary: `Take a ${single} out of the trash`, needs: "entries:write", data: ref(entry) });
		add("get", `${one}/alerts`, {
			id: `${slug}_alerts`,
			tag,
			summary: "What plugins say to know first",
			needs: "entries:read",
			data: object({ alerts: list(object({ pluginId: str, title: str, description: orNull(str), tone: { ...str, enum: ["danger", "warning", "info", "success"] } })) }),
		});
		if (def.fields.some((f) => f.type === "file")) {
			add("get", `${one}/files/{file}`, {
				id: `${slug}_file`,
				tag,
				summary: `Download a file of a ${single}`,
				needs: "entries:read",
				query: { inline: { ...str, enum: ["1"], description: "Show PDFs and images in the browser" } },
				data: {},
				download: true,
			});
		}
		if (def.scope === "customer" || def.layout.timeline) {
			add("get", `${one}/timeline`, {
				id: `${slug}_timeline`,
				tag,
				summary: "What leads to the entry, newest first, as its collection's layout.timeline says",
				needs: "entries:read",
				query: { limit: { type: "integer", minimum: 1, maximum: 100, default: 30 } },
				data: object({ items: list(object({ at: str, field: str, entry: ref("Entry") })), more: bool, undated: object({ items: list(ref("Entry")), total: { type: "integer" } }) }),
			});
		}
	}

	// ── Import, search, dashboard ──
	const main = collections.find((c) => c.scope === "customer");
	const children = collections.filter((c) => c.scope === "child");
	if (main) {
		add("post", "/import", {
			id: "import",
			tag: "Import",
			summary: "Bring in customers with everything they own",
			description: "Up to 200 customers and 5,000 entries. One invalid entry rejects the whole call. No hooks run.",
			needs: "entries:write",
			body: object({
				customers: {
					...list(
						object({
							data: ref(`${main.slug}_Create`),
							"related?": object(Object.fromEntries(children.map((c) => [`${c.slug}?`, list(object({ data: ref(`${c.slug}_Create`) }))]))),
						}),
					),
					maxItems: 200,
				},
			}),
			data: object({ customers: { type: "integer" }, entries: { type: "integer" }, ids: strings }),
			status: 201,
		});
	}
	add("get", "/search", {
		id: "search",
		tag: "Search",
		summary: "Search every collection",
		needs: "entries:read",
		query: { q: str, collections: { ...str, description: "Slugs, separated by commas" }, limit: { type: "integer" } },
		data: items({ allOf: [ref("EntryRef"), object({ snippet: { ...str, description: "Matches are in <mark>; the rest is escaped" } })] }),
	});
	add("get", "/dashboard", {
		id: "dashboard",
		tag: "Search",
		summary: "Counts and recent entries",
		needs: "entries:read",
		data: object({ counts: { type: "object", additionalProperties: { type: "integer" } }, recent: list(ref("EntryRef")) }),
	});

	add("post", "/files", {
		id: "file_upload",
		tag: "Files",
		summary: "Upload a file",
		description: "The body is the file, with its Content-Type and Content-Length; at most 50 MB. Save an entry with the id in a `file` field within a day, or it is deleted.",
		needs: "entries:write",
		query: { name: { ...str, description: "The file's name" } },
		upload: true,
		data: object({ id: str, name: str, size: { type: "integer" }, type: str }),
		status: 201,
	});

	// ── Tools ──
	add("get", "/tools", {
		id: "tools_list",
		tag: "Tools",
		summary: "What plugins offer to assistants, and you may use",
		needs: "entries:read",
		data: items(object({ name: str, description: str, effect: { ...str, enum: ["read", "write", "destructive"] }, inputSchema: { type: "object", additionalProperties: true }, outputSchema: orNull({ type: "object", additionalProperties: true }) })),
	});
	add("post", "/tools/{name}", { id: "tool_call", tag: "Tools", summary: "Use a plugin's tool", needs: "entries:read", body: { type: "object", additionalProperties: true }, data: {} });

	// ── Schema ──
	const schemaTag = "Schema";
	const manage = "schema:manage" as const;
	add("get", "/schema", { id: "schema_get", tag: schemaTag, summary: "Every collection and its fields", needs: "entries:read", data: object({ collections: list(ref("Collection")) }) });
	add("post", "/schema/collections", {
		id: "collection_create",
		tag: schemaTag,
		summary: "Create a collection",
		needs: manage,
		body: object({ slug: str, label: str, labelSingular: str, "scope?": { ...str, enum: ["child", "global"], default: "child" }, ...COLLECTION_INPUT }),
		data: ref("Collection"),
		status: 201,
	});
	add("get", "/schema/collections/{slug}", { id: "collection_get", tag: schemaTag, summary: "One collection, and what its entries take as a JSON Schema", needs: "entries:read", data: { allOf: [ref("Collection"), object({ input: { type: "object", additionalProperties: true } })] } });
	add("post", "/schema/collections/order", { id: "collections_order", tag: schemaTag, summary: "Reorder collections", needs: manage, body: object({ slugs: strings }), data: object({ collections: list(ref("Collection")) }) });
	add("patch", "/schema/collections/{slug}", {
		id: "collection_update",
		tag: schemaTag,
		summary: "Change a collection",
		needs: manage,
		body: object({ "label?": str, "labelSingular?": str, "titleField?": orNull(str), "listColumns?": strings, "layout?": ref("Layout"), ...COLLECTION_INPUT }),
		data: ref("Collection"),
	});
	add("delete", "/schema/collections/{slug}", {
		id: "collection_delete",
		tag: schemaTag,
		summary: "Delete a collection",
		needs: manage,
		query: { force: { ...str, enum: ["1"], description: "Delete its entries too" } },
		data: deleted,
	});
	add("post", "/schema/collections/{slug}/fields", {
		id: "field_create",
		tag: schemaTag,
		summary: "Add a field",
		needs: manage,
		body: object({ ...FIELD_INPUT, slug: str, label: str, type: { ...str, enum: [...FIELD_TYPES] }, "target?": str }),
		data: ref("Field"),
		status: 201,
	});
	add("post", "/schema/collections/{slug}/fields/order", { id: "fields_order", tag: schemaTag, summary: "Reorder a collection's fields", needs: manage, body: object({ slugs: strings }), data: ref("Collection") });
	add("patch", "/schema/collections/{slug}/fields/{field}", {
		id: "field_update",
		tag: schemaTag,
		summary: "Change a field",
		description: "Its type cannot change, except between `number` and `money`.",
		needs: manage,
		body: object({ ...FIELD_INPUT, "type?": { ...str, enum: ["number", "money"] } }),
		data: ref("Field"),
	});
	add("delete", "/schema/collections/{slug}/fields/{field}", { id: "field_delete", tag: schemaTag, summary: "Delete a field and its values", needs: manage, data: deleted });
	add("post", "/customers/{id}/reindex", { id: "customer_reindex", tag: schemaTag, summary: "Rebuild a customer's index rows", needs: manage, data: object({ entries: { type: "integer" } }) });

	// ── Workspace ──
	const workspace = "Workspace";
	add("get", "/app", {
		id: "app",
		tag: workspace,
		summary: "Everything the app needs to draw itself",
		data: object({
			workspace: object({ name: str }),
			access: bool,
			user: ref("User"),
			settings: ref("Settings"),
			email: object({ ready: bool, senders: list(object({ id: str, email: str, name: str })) }),
			files: object({ ready: bool, maxBytes: { type: "integer" } }),
			collections: list(ref("Collection")),
			plugins: { type: "object", additionalProperties: true },
		}),
	});
	add("get", "/settings", { id: "settings_get", tag: workspace, summary: "Read the settings", needs: "entries:read", data: ref("Settings") });
	add("patch", "/settings", {
		id: "settings_update",
		tag: workspace,
		summary: "Change the settings",
		needs: "settings:manage",
		body: object({ "name?": str, "timezone?": str, "currency?": str, "locale?": str, "dateFormat?": str }),
		data: ref("Settings"),
	});
	add("get", "/openapi.json", { id: "openapi", tag: workspace, summary: "This document, without the usual envelope", needs: "entries:read", data: {} });
	const spec = (paths["/openapi.json"]!.get as { responses: Json }).responses;
	spec[200] = { description: "OpenAPI 3.1", content: { "application/json": { schema: { type: "object" } } } };

	// ── People ──
	const people = "People and access";
	const users = "users:manage" as const;
	const role = { ...str, enum: Object.values(ROLE_NAMES) };
	add("get", "/users", { id: "users_list", tag: people, summary: "List people", needs: users, query: { q: str }, data: items(ref("User")) });
	add("patch", "/users/{id}", { id: "user_update", tag: people, summary: "Change a person", needs: users, body: object({ "name?": str, "role?": role, "disabled?": bool }), data: ref("User") });
	add("post", "/invites", { id: "invite_create", tag: people, summary: "Invite a person", needs: users, body: object({ email: str, role }), data: object({ url: str, email: str, role, emailed: bool }), status: 201 });
	add("get", "/invites/{token}", { id: "invite_get", tag: people, summary: "Look at an invite", needs: "none", data: object({ email: str, role }) });
	add("post", "/users/{id}/sign-in-link", { id: "user_sign_in_link", tag: people, summary: "Make a sign-in link to hand to a person", description: "Works once, for a day.", needs: users, data: object({ url: str }), status: 201 });
	add("get", "/tokens", { id: "tokens_list", tag: people, summary: "List API tokens", needs: users, data: items(ref("Token")) });
	add("post", "/tokens", {
		id: "token_create",
		tag: people,
		summary: "Create an API token",
		description: "The token is shown once.",
		needs: users,
		body: object({ name: str, scopes: list({ ...str, enum: [...TOKEN_SCOPES] }), "expiresAt?": time }),
		data: object({ token: str, info: ref("Token") }),
		status: 201,
	});
	add("delete", "/tokens/{id}", { id: "token_revoke", tag: people, summary: "Revoke an API token", needs: users, data: deleted });

	// ── Signing in ──
	// Better Auth serves /api/auth itself, for browsers; it is not part of this document.
	const signingIn = "Signing in";
	const providers = list(object({ id: str, label: str }));
	add("get", "/sign-in", { id: "sign_in", tag: signingIn, summary: "The ways to sign in here", needs: "none", data: object({ workspace: str, link: bool, providers, access: bool }) });
	add("get", "/setup", { id: "setup_get", tag: signingIn, summary: "Whether the workspace is set up, and what it can start from", needs: "none", data: object({ done: bool, access: bool, email: orNull(str), templates: list(object({ id: str, label: str, description: str })) }) });
	add("post", "/setup", {
		id: "setup",
		tag: signingIn,
		summary: "Set the workspace up",
		description: "Works once. The key signs its first admin in. Behind Cloudflare Access there is none, and the email is the one Access proved.",
		needs: "none",
		body: object({ name: str, "email?": str, ownerName: str, "template?": str }),
		data: object({ key: orNull(str) }),
		status: 201,
	});
	const account = "Your account";
	add("get", "/account", { id: "account_get", tag: account, summary: "You, and the accounts from elsewhere you can link", data: object({ user: ref("User"), providers }) });
	add("patch", "/account", { id: "account_update", tag: account, summary: "Change your name", body: object({ name: str }), data: ref("User") });

	// ── Email ──
	const email = "Email";
	const sender = { "name?": str, "replyTo?": orNull(str) };
	add("get", "/email", { id: "email_get", tag: email, summary: "How email is sent", needs: "email:manage", data: ref("EmailSettings") });
	add("patch", "/email", {
		id: "email_update",
		tag: email,
		summary: "Choose what sends email, and who plugins may send as",
		needs: "email:manage",
		body: object({ "provider?": orNull(str), "plugins?": { type: "object", additionalProperties: strings, description: "Plugin id to sender ids; the first is its default" } }),
		data: ref("EmailSettings"),
	});
	add("post", "/email/senders", { id: "sender_create", tag: email, summary: "Add an address to send from", needs: "email:manage", body: object({ email: str, ...sender }), data: ref("Sender"), status: 201 });
	add("patch", "/email/senders/{id}", { id: "sender_update", tag: email, summary: "Change a sender", needs: "email:manage", body: object({ ...sender, "isDefault?": { type: "boolean", const: true } }), data: ref("Sender") });
	add("delete", "/email/senders/{id}", { id: "sender_delete", tag: email, summary: "Remove a sender", needs: "email:manage", data: deleted });
	add("post", "/email/test", { id: "email_test", tag: email, summary: "Send yourself a test", needs: "email:manage", body: object({ "sender?": str }), data: object({ to: str }) });
	add("post", "/email/messages", {
		id: "email_send",
		tag: email,
		summary: "Email a customer",
		description: "Logged on the customer as a note.",
		needs: "entries:write",
		body: object({ customerId: str, to: str, subject: str, text: str, "sender?": str }),
		data: done,
		status: 201,
	});

	// ── Plugins ──
	const plugins = "Plugins";
	const pm = "plugins:manage" as const;
	add("get", "/plugins", { id: "plugins_list", tag: plugins, summary: "Installed and available plugins", needs: pm, data: object({ installed: list(ref("Plugin")), available: list(ref("CatalogPlugin")) }) });
	add("post", "/plugins", {
		id: "plugin_install",
		tag: plugins,
		summary: "Install or upgrade a plugin",
		needs: pm,
		body: { anyOf: [object({ id: { ...str, description: "From the catalog" }, "accept?": strings }), object({ manifest: { type: "object", additionalProperties: true }, code: str, "accept?": strings })] },
		data: ref("Plugin"),
		status: 201,
	});
	add("post", "/plugins/{id}/enable", { id: "plugin_enable", tag: plugins, summary: "Turn a plugin on", needs: pm, data: ref("Plugin") });
	add("post", "/plugins/{id}/disable", { id: "plugin_disable", tag: plugins, summary: "Turn a plugin off", needs: pm, data: ref("Plugin") });
	add("delete", "/plugins/{id}", { id: "plugin_uninstall", tag: plugins, summary: "Remove a plugin and its data", needs: pm, data: deleted });
	add("get", "/plugins/{id}/settings", { id: "plugin_settings_get", tag: plugins, summary: "Read a plugin's settings", needs: pm, data: ref("PluginSettings") });
	add("patch", "/plugins/{id}/settings", {
		id: "plugin_settings_update",
		tag: plugins,
		summary: "Change a plugin's settings",
		needs: pm,
		body: object({ values: { type: "object", additionalProperties: true } }),
		data: ref("PluginSettings"),
	});
	add("get", "/events", {
		id: "events_list",
		tag: plugins,
		summary: "Deliveries of after-hooks",
		needs: pm,
		query: { plugin: str, status: { ...str, enum: ["pending", "done", "failed"] }, limit: { type: "integer" } },
		data: items(ref("Delivery")),
	});
	add("post", "/events/{pluginId}/{eventId}/retry", { id: "event_retry", tag: plugins, summary: "Retry a failed delivery", needs: pm, data: done });

	for (const { manifest: m } of rt.plugins.active()) {
		for (const route of m.routes) {
			// `admin` speaks Block Kit to the app; it is not an API.
			if (route.name === "admin") continue;
			const tool = m.mcp.tools.find((t) => t.route === route.name);
			add("post", `/plugins/${m.id}/routes/${route.name}`, {
				id: `${m.id}_${route.name}`.replace(/[^a-z0-9]+/g, "_"),
				tag: m.name,
				summary: tool?.description ?? `${m.name}: ${route.name}`,
				needs: route.public ? "none" : (route.permission ?? "entries:read"),
				body: tool?.inputSchema ?? { type: "object", additionalProperties: true },
				form: true,
				data: tool?.outputSchema ?? {},
			});
		}
	}

	return {
		openapi: "3.1.0",
		info: {
			title: `${rt.workspaceName()} API`,
			version: String(rt.schema.version()),
			description: "This workspace's own API: its collections and fields, and its plugins' routes. The version is the schema's, and grows when a collection or field changes.",
		},
		servers: [{ url: `${origin}/api` }],
		security: [{ token: [] }, { session: [], csrf: [] }],
		tags: [...tags].map(([name, description]) => (description === name ? { name } : { name, description })),
		paths,
		components: {
			securitySchemes: {
				token: { type: "http", scheme: "bearer", description: "An API token, crm_…" },
				session: { type: "apiKey", in: "cookie", name: "crm_session" },
				csrf: { type: "apiKey", in: "header", name: "X-CRM-Request", description: "Always 1; needed for writes with a session cookie" },
			},
			responses: { Error: { description: "It failed", content: { "application/json": { schema: ref("Error") } } } },
			schemas,
		},
	};
}
