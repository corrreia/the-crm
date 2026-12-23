import { blocks, elements, type BlockInteraction, type Entry, type PluginContext, type SandboxedPlugin } from "@the-crm/core/plugin";

const UNPAID = ["issued", "overdue"];
const WEIGHTS = [3, 30, 9, 90, 27, 76, 81, 34, 49, 5, 50, 15, 53, 45, 62, 38, 89, 17, 73, 51];

/**
 * A Multibanco reference: sub-entity (3) + order (4) + check digits (2).
 * The check digits cover the entity and the amount too, so a payment of
 * the wrong amount, or to the wrong entity, is refused at the ATM.
 */
function mbReference(entity: string, subEntity: string, order: number, amount: number): string {
	const cents = Math.round(amount * 100);
	const id = String(order % 10_000).padStart(4, "0");
	const digits = `${entity}${subEntity}${id}${String(cents).padStart(8, "0")}`;
	let sum = 0;
	for (let i = 0; i < 20; i++) sum += Number(digits[19 - i]) * WEIGHTS[i]!;
	return `${subEntity}${id}${String(98 - (sum % 97)).padStart(2, "0")}`;
}

function formatRef(ref: unknown): string {
	const r = String(ref ?? "");
	return r.length === 9 ? `${r.slice(0, 3)} ${r.slice(3, 6)} ${r.slice(6)}` : r;
}

/** Multibanco is a euro network, so amounts are euros, written in the workspace's locale. */
function money(workspace: { locale: string }, value: unknown): string {
	return new Intl.NumberFormat(workspace.locale, { style: "currency", currency: "EUR" }).format(Number(value ?? 0));
}

/** An error whose message the caller sees: the host hides the message of anything that is not a 4xx. */
function refusal(message: string, status = 400): Error {
	return Object.assign(new Error(message), { status });
}

function today(): string {
	return new Date().toISOString().slice(0, 10);
}

async function assignReference(ctx: PluginContext, invoice: Entry): Promise<Entry> {
	const entity = String((await ctx.settings.get("entity")) ?? "");
	const subEntity = String((await ctx.settings.get("subEntity")) ?? "");
	if (!/^\d{5}$/.test(entity) || !/^\d{3}$/.test(subEntity)) throw refusal("Set a 5-digit entity and a 3-digit sub-entity in the plugin's settings");
	const total = Number(invoice.data.total ?? 0);
	if (!(total > 0) || total >= 1_000_000) throw refusal("Multibanco references need a total between €0.01 and €999,999.99");
	const order = Number((await ctx.kv.get<number>("order")) ?? 0) + 1;
	await ctx.kv.set("order", order);
	return ctx.entries!.update!("invoices", invoice.id, { mb_entity: entity, mb_reference: mbReference(entity, subEntity, order, total) });
}

async function balancePanel(ctx: PluginContext, customerId: string) {
	const { items } = await ctx.entries!.list("invoices", { customerId, filter: { state: { in: UNPAID } }, sort: "due_at", limit: 20 });
	if (!items.length) return { blocks: [blocks.context("Nothing to pay.")] };
	const overdue = items.filter((i) => i.data.state === "overdue");
	return {
		blocks: [
			blocks.fields([
				{ label: "Balance", value: money(ctx.workspace, items.reduce((s, i) => s + Number(i.data.total ?? 0), 0)) },
				{ label: "Overdue", value: overdue.length ? money(ctx.workspace, overdue.reduce((s, i) => s + Number(i.data.total ?? 0), 0)) : "None" },
			]),
			blocks.divider(),
			...items.map((i) => {
				const ref = i.data.mb_reference ? ` · Ent. ${String(i.data.mb_entity)} Ref. ${formatRef(i.data.mb_reference)}` : "";
				return blocks.section(`${i.title ?? "Invoice"} · ${money(ctx.workspace, i.data.total)} · due ${String(i.data.due_at ?? "?")}${i.data.state === "overdue" ? " · overdue" : ""}${ref}`, {
					blockId: `invoice-${i.id}`,
					...(!i.data.mb_reference && { accessory: elements.button("reference", "Reference", { value: i.id, style: "secondary" }) }),
				});
			}),
		],
	};
}

/** Every invoice matching a filter, read in full before any is changed so updates cannot shift the pages. */
async function all(ctx: PluginContext, filter: Record<string, unknown>): Promise<Entry[]> {
	const out: Entry[] = [];
	let cursor: string | undefined;
	do {
		const page = await ctx.entries!.list("invoices", { filter, sort: "due_at", limit: 100, cursor });
		out.push(...page.items);
		cursor = page.nextCursor;
	} while (cursor && out.length < 10_000);
	return out;
}

async function setLines(ctx: PluginContext, customerId: string, from: "active" | "suspended", to: "active" | "suspended"): Promise<number> {
	if (!(await ctx.schema!.get("services"))) return 0;
	const { items } = await ctx.entries!.list("services", { customerId, filter: { state: from }, limit: 50 });
	let changed = 0;
	for (const line of items) {
		// Lines suspended for another reason, such as a stolen phone, stay suspended.
		if (to === "active" && line.data.suspended_reason !== "non_payment") continue;
		await ctx.entries!.update!("services", line.id, { state: to, suspended_reason: to === "suspended" ? "non_payment" : null });
		changed++;
	}
	return changed;
}

/**
 * Paying the last overdue invoice brings back the lines suspended for it.
 * Called from the hook for others' writes and directly for this plugin's own.
 */
async function onPaid(ctx: PluginContext, customerId: string | null): Promise<number> {
	if (!customerId) return 0;
	const { total } = await ctx.entries!.list("invoices", { customerId, filter: { state: "overdue" }, limit: 1 });
	return total ? 0 : setLines(ctx, customerId, "suspended", "active");
}

async function sweep(ctx: PluginContext): Promise<{ overdue: number; suspended: number }> {
	const late = await all(ctx, { state: "issued", due_at: { lt: today() } });
	for (const invoice of late) await ctx.entries!.update!("invoices", invoice.id, { state: "overdue" });

	let suspended = 0;
	const days = Number((await ctx.settings.get("suspendAfterDays")) ?? 0);
	if (days > 0) {
		const cutoff = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
		const customers = new Set((await all(ctx, { state: "overdue", due_at: { lt: cutoff } })).map((i) => i.customerId).filter((c): c is string => !!c));
		for (const customerId of customers) suspended += await setLines(ctx, customerId, "active", "suspended");
	}
	const at = new Date().toISOString();
	await ctx.storage.runs!.put(at, { at, overdue: late.length, suspended });
	return { overdue: late.length, suspended };
}

export default {
	hooks: {
		async "plugin:activate"(_event, ctx) {
			const hour = Number((await ctx.settings.get("hourUtc")) ?? 6);
			await ctx.cron.schedule("collections", `0 ${hour} * * *`);
		},
		async cron(event, ctx) {
			if (event.name === "collections") await sweep(ctx);
		},
		async "entry:afterSave"(event, ctx) {
			if (event.collection === "invoices" && event.changes.includes("state") && event.entry.data.state === "paid") await onPaid(ctx, event.entry.customerId);
		},
	},
	routes: {
		run: (ctx) => sweep(ctx),
		async reference(ctx) {
			const invoice = await ctx.entries!.get("invoices", (ctx.input as { invoiceId: string }).invoiceId);
			if (!invoice) throw refusal("No such invoice", 404);
			if (!UNPAID.includes(String(invoice.data.state))) throw refusal(`A ${String(invoice.data.state)} invoice needs no reference`, 409);
			const { data } = invoice.data.mb_reference ? invoice : await assignReference(ctx, invoice);
			return { entity: String(data.mb_entity), reference: String(data.mb_reference), amount: Number(data.total) };
		},
		async admin(ctx) {
			const ui = ctx.ui;
			if (ui?.surface === "entry-alerts") {
				const { items } = await ctx.entries!.list("invoices", { customerId: ui.entry.id, filter: { state: "overdue" }, sort: "due_at", limit: 50 });
				if (!items.length) return { alerts: [] };
				const owed = items.reduce((s, i) => s + Number(i.data.total ?? 0), 0);
				return {
					alerts: [
						{
							title: `${money(ctx.workspace, owed)} overdue`,
							description: `${items.length} invoice${items.length > 1 ? "s" : ""}, the oldest due ${String(items[0]!.data.due_at ?? "?")}`,
							tone: "danger",
						},
					],
				};
			}
			if (ui?.surface === "entry-action") {
				const invoice = ui.entry;
				const state = String(invoice.data.state);
				if (ui.extensionId === "paid") {
					if (state === "paid") return { toast: { message: "Already paid", type: "info" } };
					if (state === "void") return { toast: { message: "This invoice is void", type: "error" } };
					await ctx.entries!.update!("invoices", invoice.id, { state: "paid", paid_at: new Date().toISOString() });
					const back = await onPaid(ctx, invoice.customerId);
					return { toast: { message: `${invoice.title ?? "Invoice"} paid${back ? `; ${back} line${back > 1 ? "s" : ""} reactivated` : ""}`, type: "success" }, refresh: true };
				}
				if (!UNPAID.includes(state)) return { toast: { message: `A ${state} invoice needs no reference`, type: "info" } };
				if (invoice.data.mb_reference) return { toast: { message: `Ent. ${String(invoice.data.mb_entity)} Ref. ${formatRef(invoice.data.mb_reference)} ${money(ctx.workspace, invoice.data.total)}`, type: "info" } };
				try {
					const updated = await assignReference(ctx, invoice);
					return { toast: { message: `Ent. ${String(updated.data.mb_entity)} Ref. ${formatRef(updated.data.mb_reference)} ${money(ctx.workspace, updated.data.total)}`, type: "success" }, refresh: true };
				} catch (error) {
					return { toast: { message: error instanceof Error ? error.message : "Could not create a reference", type: "error" } };
				}
			}

			if (ui) {
				const customerId = ui.entry.id;
				const input = ctx.input as { type: string; action_id?: string; value?: unknown };
				if (input.type === "block_action" && input.action_id === "reference" && typeof input.value === "string") {
					const invoice = await ctx.entries!.get("invoices", input.value);
					if (invoice?.customerId !== customerId || !UNPAID.includes(String(invoice.data.state))) return balancePanel(ctx, customerId);
					try {
						await assignReference(ctx, invoice);
					} catch (error) {
						return { ...(await balancePanel(ctx, customerId)), toast: { message: error instanceof Error ? error.message : "Could not create a reference", type: "error" } };
					}
					return { ...(await balancePanel(ctx, customerId)), toast: { message: "Reference created", type: "success" } };
				}
				return balancePanel(ctx, customerId);
			}

			if ((ctx.input as BlockInteraction).page?.startsWith("widget:")) {
				const count = async (state: string) => (await ctx.entries!.list("invoices", { filter: { state }, limit: 1 })).total;
				const { items } = await ctx.storage.runs!.query({ orderBy: { field: "at", direction: "desc" }, limit: 1 });
				const last = items[0]?.data;
				return {
					blocks: [
						blocks.stats([
							{ label: "Unpaid", value: await count("issued") },
							{ label: "Overdue", value: await count("overdue") },
						]),
						blocks.context(last ? `Last run ${String(last.at).slice(0, 16).replace("T", " ")} UTC: ${String(last.overdue)} became overdue` : "Has not run yet."),
					],
				};
			}
			return { blocks: [blocks.context("Open a customer to see what they owe.")] };
		},
	},
} satisfies SandboxedPlugin;
