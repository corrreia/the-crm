import type { JsonSchema } from "../json-schema.js";
import type { CollectionDef } from "../schema/types.js";
import type { WorkspaceRuntime } from "../workspace/runtime.js";
import { isRecord } from "../util.js";
import type { Envelope, Tool } from "./mcp.js";
import { inputSchema } from "./openapi.js";

type Fn = (...args: unknown[]) => Promise<unknown>;

/**
 * Runs an assistant's JavaScript away from the host, with no network and
 * nothing in reach but `namespaces`, whose functions run on the host. Never
 * throws: what goes wrong in the code comes back as `error`.
 */
export interface CodeRunner {
	run(code: string, namespaces: Record<string, Record<string, Fn>>): Promise<{ result?: unknown; error?: string; logs?: string[] }>;
}

export const CODE_TOOL = "codemode";
/** What a client reads before anything else, so it has to stay small however much a workspace has. */
export const MAX_DESCRIPTION = 5000;
const MAX_CODE = 100_000;
/** One run holds the directory's attention; more than this belongs in the import API. */
const MAX_CALLS = 200;
const MAX_HITS = 15;

// ── Types ──

const comment = (text: unknown) => (typeof text === "string" && text ? `/** ${text.replaceAll("*/", "* /").replace(/\s+/g, " ")} */ ` : "");
const key = (name: string) => (/^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name));

export function schemaToType(schema: JsonSchema, indent = ""): string {
	if (Array.isArray(schema.enum)) return schema.enum.map((v) => JSON.stringify(v)).join(" | ");
	const types = Array.isArray(schema.type) ? schema.type : [schema.type];
	return types
		.map((type) => {
			switch (type) {
				case "integer":
					return "number";
				case "string":
				case "number":
				case "boolean":
				case "null":
					return type;
				case "array": {
					const item = isRecord(schema.items) ? schemaToType(schema.items, indent) : "unknown";
					return `Array<${item}>`;
				}
				case "object": {
					const properties = Object.entries(isRecord(schema.properties) ? schema.properties : {});
					if (!properties.length) return schema.additionalProperties === false ? "{}" : "Record<string, unknown>";
					const required = new Set((schema.required as string[] | undefined) ?? []);
					const inner = `${indent}  `;
					const lines = properties.map(([name, sub]) => `${inner}${comment((sub as JsonSchema).description)}${key(name)}${required.has(name) ? "" : "?"}: ${schemaToType(sub as JsonSchema, inner)};`);
					return `{\n${lines.join("\n")}\n${indent}}`;
				}
				default:
					return "unknown";
			}
		})
		.join(" | ");
}

const ENTRY = "{ id: string; collection: string; customerId: string | null; title: string; data: Record<string, unknown>; version: number; createdBy: string | null; createdAt: string; updatedAt: string; deletedAt: string | null }";
const FIELD = "{ slug: string; label: string; type: string; required: boolean; unique: boolean; indexed: boolean; searchable: boolean; options: string[] | null; target: string | null; description: string | null }";
const PLUGIN = "{ id: string; name: string; version: string; description: string | null; capabilities: string[] }";
const SETTINGS = "{ name: string; timezone: string; currency: string; locale: string; dateFormat: string }";
const REF = "{ id: string; collection: string; customerId: string | null; title: string; updatedAt: string }";
const COLLECTION = `{ slug: string; label: string; labelSingular: string; scope: "customer" | "child" | "global"; description: string | null; titleField: string | null; fields: Array<${FIELD}> }`;
const DELETED = "{ deleted: true }";

/** What the CRM's own functions answer; the API's documents say the rest. */
const RETURNS: Record<string, string> = {
	schema_get: `{ collections: Array<{ slug: string; label: string; scope: string; description: string | null; fields: string[] }> } // with collection: { slug; label; description; scope; titleField; data: JSONSchema; filterable: string[] }`,
	search: `{ items: Array<${REF} & { snippet: string }> }`,
	entries_list: "{ items: Entry[]; total: number; nextCursor?: string }",
	entries_get: `Entry // with related: Entry & { related: Record<collection, { items: Entry[]; total: number }> }, the customer of a child entry under "customers"`,
	entries_alerts: '{ alerts: Array<{ pluginId: string; title: string; description: string | null; tone: "danger" | "warning" | "info" | "success" }> }',
	customer_timeline: "{ items: Array<{ at: string; field: string; entry: Entry }>; more: boolean; undated: { items: Entry[]; total: number } }",
	dashboard: `{ counts: Record<string, number>; recent: Array<${REF}> }`,
	entries_create: "Entry",
	entries_update: "Entry",
	entries_restore: "Entry",
	entries_trash: DELETED,
	entries_delete: DELETED,
	collection_create: COLLECTION,
	collection_update: COLLECTION,
	collection_delete: DELETED,
	field_create: FIELD,
	field_update: FIELD,
	field_delete: DELETED,
	settings_get: SETTINGS,
	settings_update: SETTINGS,
	users_list: "{ items: Array<{ id: string; email: string; name: string | null; role: string; disabled: boolean; createdAt: string; lastLoginAt: string | null }> }",
	plugins_list: `{ installed: Array<${PLUGIN} & { enabled: boolean }>; available: Array<${PLUGIN}> }`,
	plugin_install: PLUGIN,
	plugin_set_enabled: PLUGIN,
	plugin_uninstall: DELETED,
};

// ── What there is to find ──

/** Tools by the name code calls them: plugin ids have hyphens, which JavaScript names cannot. */
function functionsOf(tools: Tool[]): Map<string, Tool> {
	const out = new Map<string, Tool>();
	for (const tool of tools) {
		let name = tool.name.replaceAll("-", "_");
		while (out.has(name)) name += "_";
		out.set(name, tool);
	}
	return out;
}

const words = (text: string) =>
	text
		.normalize("NFD")
		.replace(/\p{M}/gu, "")
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter(Boolean);

function score(query: string[], name: string, text: string): number {
	const inName = words(name);
	const inText = words(text);
	let total = 0;
	for (const word of query) {
		// "invoices" should find "invoice", and "faturas" "fatura".
		const stem = word.length > 3 ? word.replace(/s$/, "") : word;
		if (inName.some((w) => w.startsWith(stem))) total += 3;
		else if (inText.some((w) => w.startsWith(stem))) total += 1;
	}
	return total;
}

const collectionText = (c: CollectionDef) => [c.label, c.labelSingular, c.description, ...c.fields.flatMap((f) => [f.slug, f.label])].filter(Boolean).join(" ");

function search(rt: WorkspaceRuntime, functions: Map<string, Tool>, q: unknown) {
	const query = words(typeof q === "string" ? q : "");
	const all = [
		...[...functions].map(([name, t]) => ({ path: `crm.${name}`, effect: t.kind as string, description: t.description, text: t.description })),
		...rt.schema.list().map((c) => ({ path: `collection.${c.slug}`, effect: "none", description: `${c.label} (${c.scope}): ${c.fields.map((f) => f.slug).join(", ")}`, text: collectionText(c) })),
	];
	const hits = all
		.map((item) => ({ item, points: query.length ? score(query, item.path, item.text) : 1 }))
		.filter((h) => h.points > 0)
		.sort((a, b) => b.points - a.points);
	const shown = query.length ? hits.slice(0, MAX_HITS) : hits;
	return { results: shown.map(({ item: { path, effect, description } }) => ({ path, effect, description })), total: hits.length };
}

function describe(rt: WorkspaceRuntime, functions: Map<string, Tool>, path: unknown): string {
	if (Array.isArray(path)) return path.map((p) => describe(rt, functions, p)).join("\n\n");
	const [namespace, ...rest] = String(path).split(".");
	const name = rest.join(".");
	const tool = namespace === "crm" ? functions.get(name) : undefined;
	if (tool) {
		const returns = tool.output ? schemaToType(tool.output) : (RETURNS[tool.name] ?? "unknown");
		return [`${comment(`${tool.description} Effect: ${tool.kind}.`).trim()}`, `crm.${name}(input: ${schemaToType(tool.input)}): Promise<${returns.split(" // ")[0]}>`, returns.includes(" // ") && `// ${returns.split(" // ")[1]}`, /\bEntry\b/.test(returns) && `type Entry = ${ENTRY}`]
			.filter(Boolean)
			.join("\n");
	}
	const def = namespace === "collection" ? rt.schema.list().find((c) => c.slug === name) : undefined;
	if (def) {
		const filterable = def.fields.filter((f) => f.indexed).map((f) => f.slug);
		return [
			comment([def.label, def.description, def.scope === "child" && "Each entry belongs to a customer: pass customerId to create one."].filter(Boolean).map((part) => String(part).replace(/([^.!?])$/, "$1.")).join(" ")).trim(),
			`type ${name}_data = ${schemaToType(inputSchema(def, "create"))}`,
			`// entries_update takes any of these fields. Filter and sort on: ${filterable.join(", ") || "none"}; sort also on createdAt, updatedAt.`,
		].join("\n");
	}
	throw new Error(`Nothing is called "${String(path)}". Find names with codemode.search("words").`);
}

// ── The tool ──

/** As many of `items` as fit in `room`, saying how many were left out. */
function fit(items: string[], room: number): string {
	const out: string[] = [];
	let used = 0;
	for (const item of items) {
		if (used + item.length + 2 > room) break;
		used += item.length + 2;
		out.push(item);
	}
	const left = items.length - out.length;
	return out.join(", ") + (left ? `${out.length ? ", " : ""}and ${left} more (codemode.search)` : "");
}

function description(rt: WorkspaceRuntime, tools: Tool[]): string {
	const functions = [...functionsOf(tools)];
	const named = (plugin: boolean) => functions.filter(([, t]) => t.name.includes("__") === plugin).map(([name, t]) => (t.kind === "read" ? name : `${name}*`));
	const plugins = named(true);
	const { currency, timezone } = rt.settings();
	const intro = `Run JavaScript in this CRM. Write the body of an async function and \`return\` what you need; there is no network, only \`crm\` and \`codemode\`.

- codemode.search("words"): find functions and collections. Returns { results: [{ path, effect, description }], total }.
- codemode.describe("crm.entries_list") or ("collection.invoices"): the TypeScript types of a function's input and answer, or of a collection's fields. Also takes a list.
- crm.<name>(input): one object in, the answer out. A refusal throws an Error whose message starts with a code, such as CONFLICT or VALIDATION_ERROR.

Collections and fields differ between workspaces: describe them before you write or filter, never guess. Do related work in one run, await every call, use Promise.all for independent reads, and return only what you need, since long answers are cut. A run may make ${MAX_CALLS} calls and take 30 seconds.

Customers are people or companies. Entries of a \`child\` collection belong to one, by customerId. Changes are live at once and are not undone if the code fails later. Pass the \`version\` you read to entries_update. Before deleting, or changing many entries, tell the person what will change.

Example, a customer's unpaid invoices:
const { items: [c] } = await crm.search({ q: "Globex", collections: ["customers"] });
if (!c) return "No such customer";
const { items, total } = await crm.entries_list({ collection: "invoices", customerId: c.id, filter: { state: { in: ["issued", "overdue"] } } });
return { customer: c.title, total, invoices: items.map((i) => [i.title, i.data.total]) };

Currency ${currency}, time zone ${timezone}.`;
	const core = `\n\nFunctions of crm (* changes something): ${named(false).join(", ")}.`;
	const collections = rt.schema.list().map((c) => `${c.slug} (${c.label.slice(0, 40)}, ${c.scope})`);
	const room = MAX_DESCRIPTION - intro.length - core.length - 150;
	const fromPlugins = plugins.length ? `\n\nFrom plugins: ${fit(plugins, room / 2)}.` : "";
	return `${intro}${core}${fromPlugins}\n\nCollections: ${fit(collections, room - fromPlugins.length)}.`;
}

export function codeToolView(rt: WorkspaceRuntime, tools: Tool[]) {
	return {
		name: CODE_TOOL,
		description: description(rt, tools),
		inputSchema: { type: "object", properties: { code: { type: "string", description: "The body of an async function, or an async arrow function" } }, required: ["code"], additionalProperties: false },
		// What the code might do: a connection that can only read never needs asking about.
		annotations: { readOnlyHint: tools.every((t) => t.kind === "read"), destructiveHint: tools.some((t) => t.kind === "destructive"), openWorldHint: false },
	};
}

/**
 * Run an assistant's code. `call` takes a tool through the same checks as a
 * direct call, by name each time: a run may create the collection it then fills.
 */
export async function runCode(rt: WorkspaceRuntime, runner: CodeRunner, tools: Tool[], code: unknown, call: (name: string, args: unknown) => Promise<Envelope>) {
	const text = (value: string, isError = false) => ({ content: [{ type: "text", text: value }], ...(isError && { isError }) });
	if (typeof code !== "string" || !code.trim()) return text("VALIDATION_ERROR: code: Required", true);
	if (code.length > MAX_CODE) return text(`VALIDATION_ERROR: code: Must be at most ${MAX_CODE} characters`, true);

	const functions = functionsOf(tools);
	const changed = new Map<string, number>();
	let calls = 0;
	let running = true;
	const crm = Object.fromEntries(
		[...functions].map(([name, tool]): [string, Fn] => [
			name,
			async (args = {}) => {
				if (!running) throw new Error("This run has ended");
				if (++calls > MAX_CALLS) throw new Error(`TOO_MANY_CALLS: One run may make ${MAX_CALLS} calls. Continue in another`);
				const result = await call(tool.name, args);
				if (!result.success) {
					const { code: reason, message, details } = result.error;
					throw new Error(`${reason}: ${message}${details === undefined ? "" : `\n${JSON.stringify(details)}`}`);
				}
				if (tool.kind !== "read") changed.set(name, (changed.get(name) ?? 0) + 1);
				return result.data ?? null;
			},
		]),
	);
	const find: Record<string, Fn> = {
		search: async (q) => search(rt, functions, q),
		describe: async (path) => describe(rt, functions, path),
	};

	let outcome: Awaited<ReturnType<CodeRunner["run"]>>;
	try {
		outcome = await runner.run(code, { codemode: find, crm });
	} finally {
		// Code left running must not go on changing things after its answer was given.
		running = false;
	}
	const logs = outcome.logs?.length ? `\n\nConsole:\n${outcome.logs.join("\n")}` : "";
	if (outcome.error !== undefined) {
		const done = [...changed].map(([name, n]) => `crm.${name} ×${n}`).join(", ");
		return text(`${outcome.error}${done ? `\n\nAlready done, and not undone: ${done}` : ""}${logs}`, true);
	}
	return text(`${outcome.result === undefined ? "The code returned nothing. Use `return`." : JSON.stringify(outcome.result)}${logs}`);
}
