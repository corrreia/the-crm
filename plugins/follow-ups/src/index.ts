import { blocks, type PluginContext, type SandboxedPlugin } from "@the-crm/core/plugin";

async function schedule(ctx: PluginContext): Promise<void> {
	const hour = Number((await ctx.settings.get("hourUtc")) ?? 8);
	await ctx.cron.schedule("sweep", `0 ${hour} * * *`);
}

/** Add one follow-up note per active contract that ends within the window. */
async function sweep(ctx: PluginContext): Promise<{ checked: number; created: number }> {
	const days = Number((await ctx.settings.get("daysAhead")) ?? 30);
	const now = new Date();
	const until = new Date(now.getTime() + days * 86_400_000).toISOString();

	let checked = 0;
	let created = 0;
	let cursor: string | undefined;
	do {
		const page = await ctx.entries!.list("contracts", {
			filter: { state: "active", end_date: { gte: now.toISOString().slice(0, 10), lte: until.slice(0, 10) } },
			sort: "end_date",
			order: "asc",
			limit: 100,
			cursor,
		});
		for (const contract of page.items) {
			checked++;
			const end = String(contract.data.end_date ?? "");
			// One note per contract and end date: a renewed contract gets a new one.
			const key = `${contract.id}:${end}`;
			if (!contract.customerId || (await ctx.storage.flagged!.get(key))) continue;
			const renews = contract.data.auto_renew ? "renews automatically" : "does not renew automatically";
			await ctx.entries!.create!(
				"notes",
				{
					subject: `Contract ${String(contract.data.number ?? contract.id)} ends ${end.slice(0, 10)}`,
					kind: "note",
					occurred_at: now.toISOString(),
					body: `The contract ${renews}. Notice period: ${contract.data.notice_days ?? "not set"} days.`,
				},
				{ customerId: contract.customerId },
			);
			await ctx.storage.flagged!.put(key, { at: now.toISOString(), contractId: contract.id });
			created++;
		}
		cursor = page.nextCursor;
	} while (cursor);
	const at = now.toISOString();
	await ctx.storage.runs!.put(at, { at, checked, created });
	return { checked, created };
}

export default {
	hooks: {
		"plugin:activate": (_event, ctx) => schedule(ctx),
		async cron(event, ctx) {
			if (event.name === "sweep") await sweep(ctx);
		},
	},
	routes: {
		run: (ctx) => sweep(ctx),
		async admin(ctx) {
			const { items } = await ctx.storage.runs!.query({ orderBy: { field: "at", direction: "desc" }, limit: 1 });
			const last = items[0]?.data;
			const [task] = await ctx.cron.list();
			return {
				blocks: [
					last
						? blocks.stats([
								{ label: "Notes added", value: Number(last.created), description: `last run ${String(last.at).slice(0, 16).replace("T", " ")} UTC` },
								{ label: "Contracts ending", value: Number(last.checked) },
							])
						: blocks.context("Has not run yet."),
					...(task ? [blocks.context(`Next run ${task.nextRunAt.slice(0, 16).replace("T", " ")} UTC`)] : []),
				],
			};
		},
	},
} satisfies SandboxedPlugin;
