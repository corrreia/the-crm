import { blocks, elements, type BlockInteraction, type PluginContext, type RouteContext, type SandboxedPlugin } from "@the-crm/core/plugin";

interface Delivery {
	at: string;
	event: string;
	collection: string;
	entryId: string;
	status: "ok" | "error";
	httpStatus: number | null;
	error: string | null;
}

async function sign(secret: string, body: string): Promise<string> {
	const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
	return [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function wanted(ctx: PluginContext, collection: string): Promise<boolean> {
	const list = String((await ctx.settings.get("objects")) ?? "")
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	return list.length === 0 || list.includes(collection);
}

/**
 * Throws on failure so the host's outbox retries with backoff; the
 * delivery log records every attempt.
 */
async function deliver(ctx: PluginContext, event: string, collection: string, entryId: string, payload: unknown): Promise<void> {
	const url = (await ctx.settings.get<string>("url")) ?? "";
	if (!url || !(await wanted(ctx, collection))) return;
	const body = JSON.stringify({ event, workspace: ctx.workspace.name, sentAt: new Date().toISOString(), data: payload });
	const headers: Record<string, string> = { "content-type": "application/json", "x-crm-event": event };
	const secret = await ctx.settings.get<string>("secret");
	if (secret) headers["x-crm-signature"] = `sha256=${await sign(secret, body)}`;

	const log: Delivery = { at: new Date().toISOString(), event, collection, entryId, status: "ok", httpStatus: null, error: null };
	try {
		const res = await ctx.http!.fetch(url, { method: "POST", headers, body });
		log.httpStatus = res.status;
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
	} catch (error) {
		log.status = "error";
		log.error = error instanceof Error ? error.message : String(error);
	}
	await ctx.storage.deliveries!.put(`${log.at}:${crypto.randomUUID().slice(0, 8)}`, log as never);
	if (log.status === "error") throw new Error(`Webhook delivery failed: ${log.error}`);
}

async function adminView(ctx: RouteContext) {
	const interaction = ctx.input as BlockInteraction;
	let toast: { message: string; type: "success" | "error" } | undefined;
	if (interaction.type === "block_action" && interaction.action_id === "test") {
		try {
			await deliver(ctx, "webhook.test", "test", "test", { hello: "world" });
			toast = { message: "Test event delivered", type: "success" };
		} catch (error) {
			toast = { message: error instanceof Error ? error.message : "Delivery failed", type: "error" };
		}
	}
	const url = await ctx.settings.get<string>("url");
	const ok = await ctx.storage.deliveries!.count({ status: "ok" });
	const failed = await ctx.storage.deliveries!.count({ status: "error" });
	const stats = blocks.stats([
		{ label: "Delivered", value: ok },
		{ label: "Failed", value: failed, ...(failed ? { trend: "down" as const } : {}) },
	]);
	if (interaction.page?.startsWith("widget:")) {
		return { blocks: url ? [stats] : [blocks.context("No endpoint set. Configure it in the plugin's settings.")] };
	}
	const { items } = await ctx.storage.deliveries!.query({ orderBy: { field: "at", direction: "desc" }, limit: 25 });
	return {
		toast,
		blocks: [
			blocks.header("Webhooks"),
			// Only the host: everyone sees this page, and such addresses often carry a secret.
			url
				? blocks.fields([{ label: "Endpoint", value: URL.canParse(url) ? new URL(url).host : "Not a valid address" }])
				: blocks.banner({ title: "No endpoint", description: "Set an endpoint URL in the plugin settings to start sending events.", variant: "alert" }),
			stats,
			blocks.actions([elements.button("test", "Send test event", { style: "primary" })]),
			blocks.table({
				columns: [
					{ key: "at", label: "When", format: "relative_time" },
					{ key: "event", label: "Event" },
					{ key: "result", label: "Result" },
				],
				rows: items.map(({ data }) => {
					const d = data as unknown as Delivery;
					return { at: d.at, event: `${d.event} · ${d.collection}`, result: d.status === "ok" ? `✓ ${d.httpStatus}` : `✗ ${d.error}` };
				}),
				pageActionId: "page",
				emptyText: "No deliveries yet.",
			}),
		],
	};
}

export default {
	hooks: {
		"entry:afterSave": (event, ctx) =>
			deliver(ctx, event.isNew ? "entry.created" : "entry.updated", event.collection, event.entry.id, {
				collection: event.collection,
				entry: event.entry,
				previous: event.previous,
				changes: event.changes,
			}),
		"entry:afterDelete": (event, ctx) =>
			deliver(ctx, event.permanent ? "entry.deleted" : "entry.trashed", event.collection, event.entry.id, { collection: event.collection, entry: event.entry }),
	},
	routes: { admin: adminView },
} satisfies SandboxedPlugin;
