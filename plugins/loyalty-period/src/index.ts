import { blocks, type BlockInteraction, type Entry, type PluginContext, type SandboxedPlugin } from "@the-crm/core/plugin";

const DAY = 86_400_000;

function addMonths(date: string, months: number): string {
	const d = new Date(`${date.slice(0, 10)}T00:00:00Z`);
	const day = d.getUTCDate();
	d.setUTCDate(1);
	d.setUTCMonth(d.getUTCMonth() + months);
	// 31 January plus one month is the last day of February, not 3 March.
	const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
	d.setUTCDate(Math.min(day, last));
	return d.toISOString().slice(0, 10);
}

interface Loyalty {
	start: string;
	end: string;
	months: number;
	elapsedMonths: number;
	daysLeft: number;
	/** What leaving today costs: the benefits not yet earned back, pro rata. */
	charge: number;
}

function loyaltyOf(contract: Entry, today = new Date()): Loyalty | null {
	const months = Number(contract.data.loyalty_months ?? 0);
	const start = typeof contract.data.start_date === "string" ? contract.data.start_date : null;
	if (!months || !start) return null;
	const end = typeof contract.data.loyalty_end === "string" ? contract.data.loyalty_end : addMonths(start, months);
	const from = Date.parse(`${start.slice(0, 10)}T00:00:00Z`);
	const to = Date.parse(`${end.slice(0, 10)}T00:00:00Z`);
	const daysLeft = Math.max(0, Math.ceil((to - today.getTime()) / DAY));
	const share = to > from ? Math.min(1, (daysLeft * DAY) / (to - from)) : 0;
	const elapsed = Math.min(months, Math.max(0, months - Math.ceil(daysLeft / 30.44)));
	return { start, end, months, elapsedMonths: elapsed, daysLeft, charge: Math.round(Number(contract.data.benefits_value ?? 0) * share * 100) / 100 };
}

/** In the workspace's currency and locale: €56,71 for a Portuguese operator, $56.71 for an American one. */
function money(workspace: { locale: string; currency: string }, value: unknown): string {
	return new Intl.NumberFormat(workspace.locale, { style: "currency", currency: workspace.currency }).format(Number(value ?? 0));
}

async function loyaltyPanel(ctx: PluginContext, customerId: string) {
	const { items } = await ctx.entries!.list("contracts", { customerId, filter: { state: "active" }, limit: 20 });
	const bound = items.map((c) => ({ c, l: loyaltyOf(c) })).filter((x): x is { c: Entry; l: Loyalty } => !!x.l);
	if (!bound.length) return { blocks: [blocks.context(items.length ? "No active contract has a loyalty period." : "No active contracts.")] };
	return {
		blocks: bound.flatMap(({ c, l }, i) => [
			...(i ? [blocks.divider()] : []),
			blocks.meter({
				label: c.title ?? "Contract",
				value: l.elapsedMonths,
				max: l.months,
				customValue: l.daysLeft ? `${l.elapsedMonths} of ${l.months} months` : "Ended",
			}),
			blocks.fields([
				{ label: "Ends", value: l.end },
				{ label: "Leaving today costs", value: l.daysLeft ? money(ctx.workspace, l.charge) : "Nothing" },
			]),
		]),
	};
}

async function schedule(ctx: PluginContext): Promise<void> {
	const hour = Number((await ctx.settings.get("hourUtc")) ?? 7);
	await ctx.cron.schedule("retention", `0 ${hour} * * *`);
}

/** One retention note per contract and loyalty end date. */
async function sweep(ctx: PluginContext): Promise<{ checked: number; created: number }> {
	const days = Number((await ctx.settings.get("daysAhead")) ?? 60);
	const today = new Date().toISOString().slice(0, 10);
	const until = new Date(Date.now() + days * DAY).toISOString().slice(0, 10);
	let checked = 0;
	let created = 0;
	let cursor: string | undefined;
	do {
		const page = await ctx.entries!.list("contracts", { filter: { state: "active", loyalty_end: { gte: today, lte: until } }, sort: "loyalty_end", limit: 100, cursor });
		for (const c of page.items) {
			checked++;
			const key = `${c.id}:${String(c.data.loyalty_end)}`;
			if (!c.customerId || (await ctx.storage.flagged!.get(key))) continue;
			await ctx.entries!.create!(
				"notes",
				{
					subject: `Loyalty on ${c.title ?? "contract"} ends ${String(c.data.loyalty_end)}`,
					kind: "note",
					occurred_at: new Date().toISOString(),
					body: "From that day the customer can leave without a charge. A good moment to call with a retention offer.",
				},
				{ customerId: c.customerId },
			);
			await ctx.storage.flagged!.put(key, { at: new Date().toISOString() });
			created++;
		}
		cursor = page.nextCursor;
	} while (cursor);
	return { checked, created };
}

export default {
	hooks: {
		"plugin:activate": (_event, ctx) => schedule(ctx),
		async cron(event, ctx) {
			if (event.name === "retention") await sweep(ctx);
		},
		"entry:beforeSave"(event) {
			if (event.collection !== "contracts") return;
			const merged = { ...(event.previous?.data ?? {}), ...event.data };
			const months = Number(merged.loyalty_months ?? 0);
			if (months > 24) return { cancel: true, reason: "A loyalty period can be at most 24 months" };
			if (!("loyalty_months" in event.data) && !("start_date" in event.data)) return;
			const start = typeof merged.start_date === "string" ? merged.start_date : null;
			return { ...event.data, loyalty_end: months && start ? addMonths(start, months) : null };
		},
	},
	routes: {
		run: (ctx) => sweep(ctx),
		async ending(ctx) {
			const days = Number((ctx.input as { days?: number }).days ?? 30);
			const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
			const { items, total } = await ctx.entries!.list("contracts", {
				filter: { state: "active", loyalty_end: { gte: iso(Date.now()), lte: iso(Date.now() + days * DAY) } },
				sort: "loyalty_end",
				order: "asc",
				limit: 100,
			});
			return {
				total,
				contracts: items.map((c) => {
					const l = loyaltyOf(c);
					return { contractId: c.id, customerId: c.customerId, title: c.title, ends: String(c.data.loyalty_end), daysLeft: l?.daysLeft ?? 0, charge: l?.charge ?? 0 };
				}),
			};
		},
		async admin(ctx) {
			const ui = ctx.ui;
			if (ui?.surface === "entry-alerts") {
				const { items } = await ctx.entries!.list("contracts", { customerId: ui.entry.id, filter: { state: "active" }, limit: 20 });
				const soon = Number((await ctx.settings.get("daysAhead")) ?? 60);
				const bound = items.map((c) => ({ c, l: loyaltyOf(c) })).filter((x): x is { c: Entry; l: Loyalty } => !!x.l && x.l.daysLeft > 0);
				return {
					alerts: bound.slice(0, 2).map(({ c, l }) =>
						l.daysLeft <= soon
							? { title: `Loyalty ends in ${l.daysLeft} days`, description: `${c.title ?? "Contract"}: free to leave from ${l.end}. A moment for a retention offer.`, tone: "warning" }
							: { title: `In loyalty until ${l.end}`, description: `${c.title ?? "Contract"}: leaving today costs ${money(ctx.workspace, l.charge)}`, tone: "info" },
					),
				};
			}
			if (ui?.surface === "entry-action") {
				const l = loyaltyOf(ui.entry);
				if (!l) return { toast: { message: "This contract has no loyalty period", type: "info" } };
				if (!l.daysLeft) return { toast: { message: `Loyalty ended on ${l.end}: no charge to leave`, type: "info" } };
				return { toast: { message: `Leaving today costs ${money(ctx.workspace, l.charge)} (${l.daysLeft} days left, until ${l.end})`, type: "info" } };
			}
			if (ui) return loyaltyPanel(ctx, ui.entry.id);

			if ((ctx.input as BlockInteraction).page?.startsWith("widget:")) {
				const today = new Date().toISOString().slice(0, 10);
				const days = Number((await ctx.settings.get("daysAhead")) ?? 60);
				const count = async (until: number) =>
					(await ctx.entries!.list("contracts", { filter: { state: "active", loyalty_end: { gte: today, lte: new Date(Date.now() + until * DAY).toISOString().slice(0, 10) } }, limit: 1 })).total;
				return {
					blocks: [
						blocks.stats([
							{ label: "Next 30 days", value: await count(30) },
							{ label: `Next ${days} days`, value: await count(days) },
						]),
					],
				};
			}
			return { blocks: [blocks.context("Open a customer to see their loyalty periods.")] };
		},
	},
} satisfies SandboxedPlugin;
