import { can, type Permission, type Principal } from "../auth/auth.js";
import { validationError } from "../entries/codec.js";
import { CrmError } from "../db/driver.js";
import { schemaIssues, type JsonSchema } from "../json-schema.js";
import { FIELD_TYPES, type CollectionDef } from "../schema/types.js";
import type { WorkspaceRuntime } from "../workspace/runtime.js";
import { isRecord } from "../util.js";
import { CODE_TOOL, codeToolView, runCode } from "./codemode.js";
import { inputSchema } from "./openapi.js";

/** Newest first; the first is offered to a client asking for one we don't know. */
const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const MAX_BATCH = 20;

export type Envelope = { success: true; data: unknown } | { success: false; error: { code: string; message: string; details?: unknown }; status?: number };
type Args = Record<string, unknown>;

export interface McpHost {
	rt: WorkspaceRuntime;
	principal: Principal;
	/** Run a request through the HTTP API's own router, as this caller. */
	api: (method: string, parts: string[], opts?: { query?: Record<string, unknown>; body?: unknown }) => Promise<Envelope>;
	/** Run a plugin's route as this caller. */
	pluginRoute: (pluginId: string, route: string, input: Args) => Promise<Envelope>;
}

export interface Tool {
	name: string;
	description: string;
	needs: Permission;
	kind: "read" | "write" | "destructive";
	input: JsonSchema;
	output?: JsonSchema;
	run: (args: Args, host: McpHost) => Promise<Envelope>;
}

const str = (description?: string): JsonSchema => ({ type: "string", ...(description && { description }) });
const bool = (description?: string): JsonSchema => ({ type: "boolean", ...(description && { description }) });
function input(properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema {
	return { type: "object", properties, ...(required.length && { required }), additionalProperties: false };
}
const s = (value: unknown) => String(value);

const FIELD_PROPERTIES: Record<string, JsonSchema> = {
	label: str(),
	required: bool(),
	unique: bool("No two entries share a value"),
	indexed: bool("Can be filtered and sorted on"),
	searchable: bool("Part of full-text search"),
	defaultValue: {},
	options: { type: "array", items: str(), description: "Choices of a select or multiSelect" },
	min: { type: ["number", "null"] },
	max: { type: ["number", "null"] },
	description: str("Help text under the input"),
};

function fieldsFor(def: CollectionDef) {
	return {
		slug: def.slug,
		label: def.label,
		description: def.description,
		scope: def.scope,
		titleField: def.titleField,
		data: inputSchema(def, "create"),
		filterable: def.fields.filter((f) => f.indexed).map((f) => f.slug),
	};
}

/** The API's own operations as tools. Each goes through the router, which checks permissions, validates and runs hooks. */
function coreTools(rt: WorkspaceRuntime): Tool[] {
	const slugs = rt.schema.list().map((c) => c.slug);
	const collection: JsonSchema = { type: "string", enum: slugs };
	const id = str("The entry's id");
	const one = { collection, id };
	return [
		{
			name: "schema_get",
			description: "The workspace's collections. Without `collection`, a short list; with it, that collection's fields as a JSON Schema for `data`, and which fields can be filtered. Look here before writing entries or filtering.",
			needs: "entries:read",
			kind: "read",
			input: input({ collection }),
			run: async (a) => {
				if (a.collection) return { success: true, data: fieldsFor(rt.schema.require(s(a.collection))) };
				return { success: true, data: { collections: rt.schema.list().map((c) => ({ slug: c.slug, label: c.label, scope: c.scope, description: c.description, fields: c.fields.map((f) => f.slug) })) } };
			},
		},
		{
			name: "search",
			description: "Full-text search over every collection: customers by name, email or tax number, invoices by number, and so on. Returns ids and titles; read one with entries_get.",
			needs: "entries:read",
			kind: "read",
			input: input({ q: str("Words to look for"), collections: { type: "array", items: collection }, limit: { type: "integer", minimum: 1, maximum: 50 } }, ["q"]),
			run: (a, h) => h.api("GET", ["search"], { query: { q: a.q, collections: (a.collections as string[] | undefined)?.join(","), limit: a.limit } }),
		},
		{
			name: "entries_list",
			description: 'List a collection\'s entries. `filter` takes conditions on filterable fields, all of which must hold: {"state":"issued"}, {"state":{"in":["issued","overdue"]}}, {"total":{"gte":100}}, {"end_date":{"lte":"2027-01-31"}}, {"phone":null}. `total` counts every match, so a limit of 1 is enough to count.',
			needs: "entries:read",
			kind: "read",
			input: input(
				{
					collection,
					customerId: str("Only this customer's entries"),
					q: str("Full-text search"),
					filter: { type: "object" },
					sort: str("A filterable field, createdAt or updatedAt"),
					order: { type: "string", enum: ["asc", "desc"] },
					limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
					cursor: str("nextCursor of the page before"),
					trash: bool("List the trash instead"),
				},
				["collection"],
			),
			run: (a, h) =>
				h.api("GET", ["entries", s(a.collection)], {
					query: { customer: a.customerId, q: a.q, filter: a.filter && JSON.stringify(a.filter), sort: a.sort, order: a.order, limit: a.limit ?? 20, cursor: a.cursor, trash: a.trash ? "1" : undefined },
				}),
		},
		{
			name: "entries_get",
			description: "Read one entry. For a customer, `related` adds the first page of everything they have; for an entry that belongs to a customer, it adds the customer.",
			needs: "entries:read",
			kind: "read",
			input: input({ ...one, related: bool() }, ["collection", "id"]),
			run: (a, h) => h.api("GET", ["entries", s(a.collection), s(a.id)], { query: { include: a.related ? "related" : undefined } }),
		},
		{
			name: "entries_alerts",
			description: "What the plugins say to know first about an entry, such as an overdue balance or a loyalty period about to end.",
			needs: "entries:read",
			kind: "read",
			input: input(one, ["collection", "id"]),
			run: (a, h) => h.api("GET", ["entries", s(a.collection), s(a.id), "alerts"]),
		},
		{
			name: "customer_timeline",
			description: "What a customer has and what leads to them, newest first, as set in the CRM.",
			needs: "entries:read",
			kind: "read",
			input: input({ customerId: str(), limit: { type: "integer", minimum: 1, maximum: 100 } }, ["customerId"]),
			run: (a, h) => h.api("GET", ["entries", "customers", s(a.customerId), "timeline"], { query: { limit: a.limit } }),
		},
		{
			name: "dashboard",
			description: "How many entries each collection has, and the most recently changed.",
			needs: "entries:read",
			kind: "read",
			input: input({}),
			run: (_a, h) => h.api("GET", ["dashboard"]),
		},
		{
			name: "entries_create",
			description: "Create an entry. It is live at once. `data` holds the collection's fields (see schema_get); entries of a `child` collection need `customerId`.",
			needs: "entries:write",
			kind: "write",
			input: input({ collection, data: { type: "object" }, customerId: str("The customer it belongs to") }, ["collection", "data"]),
			run: (a, h) => h.api("POST", ["entries", s(a.collection)], { body: { data: a.data, customerId: a.customerId } }),
		},
		{
			name: "entries_update",
			description: "Change an entry's fields; fields left out stay as they are. Pass the `version` you read, so that somebody else's change in between is refused instead of overwritten.",
			needs: "entries:write",
			kind: "write",
			input: input({ ...one, data: { type: "object" }, version: { type: "integer" }, customerId: str("Move the entry to this customer") }, ["collection", "id"]),
			run: (a, h) => h.api("PATCH", ["entries", s(a.collection), s(a.id)], { body: { data: a.data, version: a.version, customerId: a.customerId } }),
		},
		{
			name: "entries_trash",
			description: "Move an entry to the trash. entries_restore brings it back.",
			needs: "entries:write",
			kind: "destructive",
			input: input(one, ["collection", "id"]),
			run: (a, h) => h.api("DELETE", ["entries", s(a.collection), s(a.id)]),
		},
		{
			name: "entries_restore",
			description: "Take an entry out of the trash.",
			needs: "entries:write",
			kind: "write",
			input: input(one, ["collection", "id"]),
			run: (a, h) => h.api("POST", ["entries", s(a.collection), s(a.id), "restore"]),
		},
		{
			name: "entries_delete",
			description: "Delete an entry for good. Deleting a customer deletes everything they have. This cannot be undone.",
			needs: "entries:delete",
			kind: "destructive",
			input: input(one, ["collection", "id"]),
			run: (a, h) => h.api("DELETE", ["entries", s(a.collection), s(a.id)], { query: { permanent: "1" } }),
		},
		{
			name: "collection_create",
			description: "Create a collection. `child` entries belong to a customer; `global` ones to the whole workspace. Add its fields with field_create.",
			needs: "schema:manage",
			kind: "write",
			input: input(
				{ slug: str("Lower case, such as site_visits"), label: str("Plural"), labelSingular: str(), scope: { type: "string", enum: ["child", "global"] }, description: str(), icon: str("A Phosphor icon name"), group: str("Heading in the sidebar") },
				["slug", "label", "labelSingular"],
			),
			run: (a, h) => h.api("POST", ["schema", "collections"], { body: a }),
		},
		{
			name: "collection_update",
			description: "Change a collection's names, icon, group, title field or list columns.",
			needs: "schema:manage",
			kind: "write",
			input: input({ collection, label: str(), labelSingular: str(), description: str(), icon: str(), group: str(), titleField: str(), listColumns: { type: "array", items: str() } }, ["collection"]),
			run: ({ collection: slug, ...rest }, h) => h.api("PATCH", ["schema", "collections", s(slug)], { body: rest }),
		},
		{
			name: "collection_delete",
			description: "Delete a collection. One that has entries is refused unless `force` is true, which deletes them too. This cannot be undone.",
			needs: "schema:manage",
			kind: "destructive",
			input: input({ collection, force: bool() }, ["collection"]),
			run: (a, h) => h.api("DELETE", ["schema", "collections", s(a.collection)], { query: { force: a.force ? "1" : undefined } }),
		},
		{
			name: "field_create",
			description: "Add a field to a collection. A `reference` needs `target`, the collection it points at.",
			needs: "schema:manage",
			kind: "write",
			input: input({ collection, slug: str(), type: { type: "string", enum: [...FIELD_TYPES] }, target: collection, ...FIELD_PROPERTIES }, ["collection", "slug", "label", "type"]),
			run: ({ collection: slug, ...rest }, h) => h.api("POST", ["schema", "collections", s(slug), "fields"], { body: rest }),
		},
		{
			name: "field_update",
			description: "Change a field. Its type can only change between number and money.",
			needs: "schema:manage",
			kind: "write",
			input: input({ collection, field: str("The field's slug"), type: { type: "string", enum: ["number", "money"] }, ...FIELD_PROPERTIES }, ["collection", "field"]),
			run: ({ collection: slug, field, ...rest }, h) => h.api("PATCH", ["schema", "collections", s(slug), "fields", s(field)], { body: rest }),
		},
		{
			name: "field_delete",
			description: "Delete a field and its value in every entry. This cannot be undone.",
			needs: "schema:manage",
			kind: "destructive",
			input: input({ collection, field: str("The field's slug") }, ["collection", "field"]),
			run: (a, h) => h.api("DELETE", ["schema", "collections", s(a.collection), "fields", s(a.field)]),
		},
		{
			name: "settings_get",
			description: "The workspace's name, time zone, currency, locale and date format.",
			needs: "entries:read",
			kind: "read",
			input: input({}),
			run: (_a, h) => h.api("GET", ["settings"]),
		},
		{
			name: "settings_update",
			description: "Change the workspace's settings.",
			needs: "settings:manage",
			kind: "write",
			input: input({ name: str(), timezone: str("IANA name"), currency: str("ISO 4217 code"), locale: str("BCP 47 tag"), dateFormat: str() }),
			run: (a, h) => h.api("PATCH", ["settings"], { body: a }),
		},
		{
			name: "users_list",
			description: "The people who can sign in, and their roles.",
			needs: "users:manage",
			kind: "read",
			input: input({ q: str("Name or email") }),
			run: (a, h) => h.api("GET", ["users"], { query: { q: a.q } }),
		},
		{
			name: "plugins_list",
			description: "Installed plugins, and those that can be installed.",
			needs: "plugins:manage",
			kind: "read",
			input: input({}),
			run: (_a, h) => h.api("GET", ["plugins"]),
		},
		{
			name: "plugin_install",
			description: "Install a plugin from the catalog, or upgrade it. It gets the capabilities plugins_list shows.",
			needs: "plugins:manage",
			kind: "write",
			input: input({ id: str() }, ["id"]),
			run: (a, h) => h.api("POST", ["plugins"], { body: { id: a.id } }),
		},
		{
			name: "plugin_set_enabled",
			description: "Turn an installed plugin on or off. Its data stays.",
			needs: "plugins:manage",
			kind: "write",
			input: input({ id: str(), enabled: bool() }, ["id", "enabled"]),
			run: (a, h) => h.api("POST", ["plugins", s(a.id), a.enabled ? "enable" : "disable"]),
		},
		{
			name: "plugin_uninstall",
			description: "Remove a plugin and the data it stored for itself. This cannot be undone.",
			needs: "plugins:manage",
			kind: "destructive",
			input: input({ id: str() }, ["id"]),
			run: (a, h) => h.api("DELETE", ["plugins", s(a.id)]),
		},
	];
}

export function pluginToolName(pluginId: string, tool: string): string {
	return `${pluginId}__${tool}`;
}

export function pluginTools(rt: WorkspaceRuntime): Tool[] {
	return rt.plugins.active().flatMap(({ manifest: m }) =>
		m.mcp.tools.flatMap((tool): Tool[] => {
			const route = m.routes.find((r) => r.name === tool.route);
			if (!route?.permission) return [];
			return [
				{
					name: pluginToolName(m.id, tool.name),
					description: `${tool.description} (${m.name} plugin)`,
					needs: route.permission,
					kind: tool.destructive ? "destructive" : route.permission === "entries:read" ? "read" : "write",
					input: tool.inputSchema,
					output: tool.outputSchema,
					run: async (args, h) => {
						const result = await h.pluginRoute(m.id, tool.route, args);
						if (result.success && tool.outputSchema && schemaIssues(tool.outputSchema, result.data).length) {
							rt.log({ level: "warn", plugin: m.id, message: `Tool ${tool.name} returned something else than its outputSchema`, data: schemaIssues(tool.outputSchema, result.data).slice(0, 5) });
							return { success: false, error: { code: "INVALID_PLUGIN_OUTPUT", message: `Plugin ${m.id} returned an invalid result` } };
						}
						return result;
					},
				},
			];
		}),
	);
}

function toolView(tool: Tool) {
	return {
		name: tool.name,
		description: tool.description,
		inputSchema: tool.input,
		...(tool.output && { outputSchema: tool.output }),
		annotations: { readOnlyHint: tool.kind === "read", destructiveHint: tool.kind === "destructive", openWorldHint: false },
	};
}

function toolResult(tool: Tool, result: Envelope) {
	if (!result.success) {
		const { code, message, details } = result.error;
		const text = `${code}: ${message}${details === undefined ? "" : `\n${JSON.stringify(details)}`}`;
		return { content: [{ type: "text", text }], isError: true };
	}
	return {
		content: [{ type: "text", text: JSON.stringify(result.data ?? null) }],
		...(tool.output && { structuredContent: result.data }),
	};
}

class RpcError extends Error {
	constructor(
		readonly code: number,
		message: string,
	) {
		super(message);
	}
}

export async function callTool(tool: Tool, args: unknown, host: McpHost): Promise<Envelope> {
	const issues = schemaIssues(tool.input, args);
	if (issues.length) {
		const { code, message, details } = validationError(issues);
		return { success: false, error: { code, message, details } };
	}
	return tool.run(args as Args, host);
}

async function dispatch(host: McpHost, method: string, params: Args): Promise<unknown> {
	const { rt, principal } = host;
	const runner = rt.codeRunner;
	// Built per request: collections and plugins change, and a caller only sees what it may use.
	const tools = () => [...coreTools(rt), ...pluginTools(rt)].filter((t) => can(principal, t.needs));
	switch (method) {
		case "initialize":
			return {
				protocolVersion: PROTOCOLS.includes(params.protocolVersion as string) ? params.protocolVersion : PROTOCOLS[0],
				capabilities: { tools: {} },
				serverInfo: { name: "the-crm", title: rt.workspaceName(), version: "1.0.0" },
				instructions:
					`A CRM. Customers are people or companies; what belongs to a customer (contacts, notes and the workspace's other \`child\` collections) carries its customerId. ${runner ? "Everything is done with the codemode tool, whose description says how" : "Call schema_get first"}: collections and fields differ between workspaces. Changes are live at once and recorded with who made them.`,
			};
		case "ping":
			return {};
		case "tools/list":
			return { tools: runner ? [codeToolView(rt, tools())] : tools().map(toolView) };
		case "tools/call": {
			const unknown = () => new RpcError(-32602, `Unknown tool: ${String(params.name)}`);
			const args = params.arguments ?? {};
			if (runner) {
				if (params.name !== CODE_TOOL) throw unknown();
				return runCode(rt, runner, tools(), isRecord(args) ? args.code : undefined, async (name, input) => {
					const tool = tools().find((t) => t.name === name);
					return tool ? callTool(tool, input, host) : { success: false, error: { code: "NOT_FOUND", message: `${name} is no longer available` } };
				});
			}
			const tool = tools().find((t) => t.name === params.name);
			if (!tool) throw unknown();
			return toolResult(tool, await callTool(tool, args, host));
		}
		default:
			throw new RpcError(-32601, `Unknown method: ${method}`);
	}
}

const rpc = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "private, no-store", ...headers } });
const rpcError = (id: unknown, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });

/**
 * The Model Context Protocol over Streamable HTTP, without sessions: every
 * request stands alone and is answered with JSON, as EmDash's does.
 *
 * Clients get one tool, which runs code. Only a deployment that has nowhere
 * to run it lists every tool separately.
 */
export async function handleMcp(host: McpHost, request: Request, text: () => Promise<string>): Promise<Response> {
	if (request.method !== "POST") return rpc(rpcError(null, -32000, "Use POST: this endpoint keeps no session"), 405, { allow: "POST" });
	const version = request.headers.get("mcp-protocol-version");
	if (version && !PROTOCOLS.includes(version)) return rpc(rpcError(null, -32000, `Unsupported protocol version; use one of ${PROTOCOLS.join(", ")}`), 400);

	let body: unknown;
	try {
		body = JSON.parse(await text());
	} catch (error) {
		if (error instanceof CrmError) return rpc(rpcError(null, -32000, error.message), error.status);
		return rpc(rpcError(null, -32700, "Not valid JSON"), 400);
	}
	const messages = Array.isArray(body) ? body : [body];
	if (!messages.length || messages.length > MAX_BATCH) return rpc(rpcError(null, -32600, `Send 1 to ${MAX_BATCH} messages`), 400);

	const answers: unknown[] = [];
	for (const message of messages) {
		if (!isRecord(message) || message.jsonrpc !== "2.0") {
			answers.push(rpcError(null, -32600, "Not a JSON-RPC 2.0 message"));
			continue;
		}
		// Notifications, and answers to requests we never make, get no reply.
		if (typeof message.method !== "string" || message.id === undefined) continue;
		try {
			answers.push({ jsonrpc: "2.0", id: message.id, result: await dispatch(host, message.method, isRecord(message.params) ? message.params : {}) });
		} catch (error) {
			if (error instanceof RpcError) answers.push(rpcError(message.id, error.code, error.message));
			else {
				host.rt.log({ level: "error", message: "Unhandled MCP error", data: error instanceof Error ? (error.stack ?? error.message) : String(error) });
				answers.push(rpcError(message.id, -32603, "Something went wrong"));
			}
		}
	}
	if (!answers.length) return new Response(null, { status: 202 });
	return rpc(Array.isArray(body) ? answers : answers[0]);
}
