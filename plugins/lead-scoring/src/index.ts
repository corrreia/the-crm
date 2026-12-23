import { blocks, type BlockInteraction, type PluginContext, type SandboxedPlugin } from "@the-crm/core/plugin";

interface Factor {
	label: string;
	points: number;
}

const ENGAGEMENT: Record<string, number> = { email: 3, call: 8, meeting: 12, note: 1 };

function list(value: unknown): string[] {
	return String(value ?? "")
		.toLowerCase()
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
}

/** Fit (who they are) plus engagement (notes logged on them), capped at 100. */
async function score(ctx: PluginContext, data: Record<string, unknown>, customerId?: string): Promise<{ total: number; factors: Factor[] }> {
	const factors: Factor[] = [];
	const email = typeof data.email === "string" ? data.email : "";
	const domain = email.split("@")[1] ?? "";
	if (email) factors.push({ label: "Has an email", points: 10 });
	if (domain && !list(await ctx.settings.get("freeDomains")).includes(domain)) factors.push({ label: "Business email domain", points: 15 });
	if (data.kind === "company") factors.push({ label: "A company", points: 15 });
	if (data.tax_id) factors.push({ label: "Has a tax ID", points: 10 });
	if (data.phone) factors.push({ label: "Has a phone number", points: 5 });

	if (customerId) {
		const { items, total } = await ctx.entries!.list("notes", { customerId, limit: 100 });
		const engagement = Math.min(45, items.reduce((sum, n) => sum + (ENGAGEMENT[String(n.data.kind)] ?? 0), 0));
		if (engagement > 0) factors.push({ label: `Engagement (${total} notes)`, points: engagement });
	}
	return { total: Math.min(100, factors.reduce((s, f) => s + f.points, 0)), factors };
}

async function hasScoreField(ctx: PluginContext): Promise<boolean> {
	return !!(await ctx.schema!.get("customers"))?.fields.some((f) => f.slug === "lead_score");
}

async function remember(ctx: PluginContext, id: string, name: unknown, total: number): Promise<void> {
	await ctx.storage.scores!.put(id, { score: total, name: String(name ?? id), at: new Date().toISOString() });
}

export default {
	hooks: {
		async "entry:beforeSave"(event, ctx) {
			if (event.collection !== "customers" || !(await hasScoreField(ctx))) return;
			const merged = { ...(event.previous?.data ?? {}), ...event.data };
			const { total } = await score(ctx, merged, event.id);
			return { ...event.data, lead_score: total };
		},
		async "entry:afterSave"(event, ctx) {
			if (event.collection === "customers") {
				const { total } = await score(ctx, event.entry.data, event.entry.id);
				await remember(ctx, event.entry.id, event.entry.data.name, total);
				return;
			}
			// A note changes its customer's engagement.
			if (event.collection !== "notes" || !event.entry.customerId) return;
			const customer = await ctx.entries!.get("customers", event.entry.customerId);
			if (!customer) return;
			const { total } = await score(ctx, customer.data, customer.id);
			await remember(ctx, customer.id, customer.data.name, total);
			if ((await hasScoreField(ctx)) && total !== customer.data.lead_score) await ctx.entries!.update!("customers", customer.id, { lead_score: total });
		},
	},
	routes: {
		async admin(ctx) {
			// On a customer's page: the score and what makes it up, or a fresh score on demand.
			if (ctx.ui) {
				const customer = ctx.ui.entry;
				const { total, factors } = await score(ctx, customer.data, customer.id);
				if (ctx.ui.surface === "entry-action") {
					await remember(ctx, customer.id, customer.data.name, total);
					if ((await hasScoreField(ctx)) && total !== customer.data.lead_score) await ctx.entries!.update!("customers", customer.id, { lead_score: total });
					return { toast: { message: `${customer.title}: ${total} / 100`, type: "success" }, refresh: true };
				}
				return {
					blocks: [
						blocks.meter({ label: "Score", value: total, max: 100, customValue: `${total} / 100` }),
						factors.length
							? blocks.fields(factors.map((f) => ({ label: f.label, value: `+${f.points}` })))
							: blocks.context("Nothing counts towards the score yet."),
					],
				};
			}
			const interaction = ctx.input as BlockInteraction;
			const widget = interaction.page?.startsWith("widget:");
			const { items } = await ctx.storage.scores!.query({ orderBy: { field: "score", direction: "desc" }, limit: widget ? 5 : 50 });
			const rows = items.map(({ id, data }) => ({ name: String(data.name), score: Number(data.score), id }));
			const table = blocks.table({
				columns: [
					{ key: "name", label: "Customer" },
					{ key: "score", label: "Score", format: "number" },
				],
				rows,
				pageActionId: "page",
				emptyText: "No customer scored yet.",
			});
			return { blocks: [table] };
		},
	},
} satisfies SandboxedPlugin;
