import { blocks, definePlugin, elements, type BlockInteraction, type Origin } from "@the-crm/core/plugin";

interface Entry {
	at: string;
	collection: string;
	entryId: string;
	customerId: string | null;
	title: string;
	action: "created" | "updated" | "trashed" | "deleted";
	changes: Array<{ field: string; from: unknown; to: unknown }>;
	actor: string;
}

/** Ends the actor of a change an AI assistant made for somebody. */
const ASSISTANT = "+assistant";

function actor(origin: Origin): string {
	if (origin.source === "api") return `${origin.userId ? `user:${origin.userId}` : "api"}${origin.via ? ASSISTANT : ""}`;
	if (origin.source === "plugin") return `plugin:${origin.pluginId}`;
	return "system";
}

function short(value: unknown): string {
	if (value === null || value === undefined || value === "") return "∅";
	const text = typeof value === "string" ? value : JSON.stringify(value);
	return text.length > 60 ? `${text.slice(0, 57)}…` : text;
}

function titleOf(data: Record<string, unknown>): string {
	for (const key of ["name", "title", "number", "subject", "email"]) if (typeof data[key] === "string" && data[key]) return data[key] as string;
	return "";
}

function keyOf(e: Entry): string {
	return `${e.at}:${e.collection}:${e.entryId}:${crypto.randomUUID().slice(0, 8)}`;
}

const COLUMNS = [
	{ key: "when", label: "When", format: "relative_time" as const },
	{ key: "entry", label: "Entry" },
	{ key: "who", label: "Who" },
	{ key: "what", label: "What" },
];

/**
 * Native plugin: a field-level history of every change to every customer
 * and everything they own: who changed what, and when.
 */
export default definePlugin({
	id: "audit-log",
	version: "2.1.0",
	name: "Audit log",
	description: "Field-level history of every change, by whom and when.",
	author: "the-crm",
	capabilities: ["entries:read", "schema:read", "users:read"],
	storage: { entries: { indexes: ["at", "collection", "entryId", "customerId"] } },
	settings: {
		retentionDays: { type: "number", label: "Keep history for (days)", default: 365, min: 1, max: 3650 },
	},
	admin: {
		pages: [{ path: "/", label: "Audit log", icon: "ClockCounterClockwise" }],
		widgets: [{ id: "recent", title: "Audit log", size: "half" }],
	},
	hooks: {
		"plugin:activate": async (_event, ctx) => {
			await ctx.cron.schedule("prune", "@daily");
		},
		"entry:afterSave": {
			priority: 50,
			handler: async (event, ctx) => {
				const entry: Entry = {
					at: event.entry.updatedAt,
					collection: event.collection,
					entryId: event.entry.id,
					customerId: event.entry.customerId,
					title: titleOf(event.entry.data),
					action: event.isNew ? "created" : "updated",
					changes: event.changes.map((field) => ({ field, from: event.previous?.data[field] ?? null, to: event.entry.data[field] ?? null })),
					actor: actor(event.origin),
				};
				await ctx.storage.entries!.put(keyOf(entry), entry as never);
			},
		},
		"entry:afterDelete": async (event, ctx) => {
			const entry: Entry = {
				at: new Date().toISOString(),
				collection: event.collection,
				entryId: event.entry.id,
				customerId: event.entry.customerId,
				title: titleOf(event.entry.data),
				action: event.permanent ? "deleted" : "trashed",
				changes: [],
				actor: actor(event.origin),
			};
			await ctx.storage.entries!.put(keyOf(entry), entry as never);
		},
		cron: async (event, ctx) => {
			if (event.name !== "prune") return;
			const days = Number((await ctx.settings.get("retentionDays")) ?? 365);
			const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
			for (;;) {
				const { items } = await ctx.storage.entries!.query({ where: { at: { lt: cutoff } }, limit: 100 });
				if (!items.length) break;
				for (const item of items) await ctx.storage.entries!.delete(item.id);
			}
		},
	},
	routes: {
		admin: async (ctx) => {
			const interaction = ctx.input as BlockInteraction;
			const users = new Map((await ctx.users!.list()).map((u) => [`user:${u.id}`, u.name ?? u.email]));
			const who = (a: string) => {
				const person = a.endsWith(ASSISTANT) ? a.slice(0, -ASSISTANT.length) : a;
				return `${users.get(person) ?? person}${person === a ? "" : " (assistant)"}`;
			};
			const describe = (e: Entry) =>
				e.action === "updated" ? e.changes.map((c) => `${c.field}: ${short(c.from)} → ${short(c.to)}`).join("; ") || "saved" : e.action;
			const row = (e: Entry) => ({ when: e.at, entry: `${e.collection} · ${e.title || e.entryId}`, who: who(e.actor), what: describe(e) });

			if (interaction.page?.startsWith("widget:")) {
				const { items } = await ctx.storage.entries!.query({ orderBy: { field: "at", direction: "desc" }, limit: 5 });
				return {
					blocks: [blocks.table({ columns: COLUMNS, rows: items.map((i) => row(i.data as unknown as Entry)), pageActionId: "page", emptyText: "Nothing has changed yet." })],
				};
			}

			const filter =
				interaction.type === "block_action" && interaction.action_id === "filter" && typeof interaction.value === "string" ? interaction.value : undefined;
			const cursor = interaction.type === "block_action" && interaction.action_id === "page" && typeof interaction.value === "string" ? interaction.value : undefined;
			const { items, cursor: next } = await ctx.storage.entries!.query({
				where: filter ? { collection: filter } : undefined,
				orderBy: { field: "at", direction: "desc" },
				limit: 50,
				cursor,
			});
			const collections = (await ctx.schema?.list())?.map((c) => c.slug) ?? ["customers", "contracts", "subscriptions", "invoices", "notes"];
			return {
				blocks: [
					blocks.header("Audit log"),
					blocks.stats([{ label: "Changes kept", value: await ctx.storage.entries!.count() }]),
					blocks.actions([
						elements.button("filter", "All", { value: "", style: filter ? "secondary" : "primary" }),
						...collections.map((c) => elements.button("filter", c, { value: c, style: c === filter ? "primary" : "secondary" })),
					]),
					blocks.table({
						columns: COLUMNS,
						rows: items.map((i) => row(i.data as unknown as Entry)),
						pageActionId: "page",
						nextCursor: next,
						emptyText: "Nothing has changed yet.",
					}),
				],
			};
		},
	},
});
