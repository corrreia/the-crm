import { blocks, elements, type PluginContext, type SandboxedPlugin } from "@the-crm/core/plugin";

const PRIORITIES = [
	{ label: "Low", value: "low" },
	{ label: "Normal", value: "normal" },
	{ label: "High", value: "high" },
];

async function supportPanel(ctx: PluginContext, customerId: string) {
	const { items, total } = await ctx.entries!.list("tickets", {
		customerId,
		filter: { state: "open" },
		sort: "opened_at",
		order: "desc",
		limit: 5,
	});
	return {
		blocks: [
			...(total ? [] : [blocks.context("No open tickets.")]),
			...items.map((t) =>
				blocks.section(`${t.title} · ${String(t.data.priority ?? "normal")}`, {
					blockId: `ticket-${t.id}`,
					accessory: elements.button("close", "Close", { value: t.id, style: "secondary" }),
				}),
			),
			...(total > items.length ? [blocks.context(`${total - items.length} more open`)] : []),
			blocks.divider(),
			blocks.form({
				blockId: "open",
				fields: [
					elements.textInput("subject", "Subject", { placeholder: "What do they need?" }),
					elements.select("priority", "Priority", PRIORITIES, { initialValue: "normal" }),
				],
				submit: { label: "Open ticket", actionId: "open" },
			}),
		],
	};
}

async function setState(ctx: PluginContext, id: string, state: "open" | "closed") {
	return ctx.entries!.update!("tickets", id, { state, closed_at: state === "closed" ? new Date().toISOString() : null });
}

export default {
	routes: {
		async admin(ctx) {
			const ui = ctx.ui;
			if (ui?.surface === "entry-alerts") {
				const { items, total } = await ctx.entries!.list("tickets", { customerId: ui.entry.id, filter: { state: "open", priority: "high" }, sort: "opened_at", limit: 3 });
				if (!total) return { alerts: [] };
				return {
					alerts: [{ title: `${total} urgent ticket${total > 1 ? "s" : ""} open`, description: items.map((t) => t.title).join(" · "), tone: "warning" }],
				};
			}
			if (!ui) return { blocks: [blocks.context("Open a customer to see their tickets.")] };

			// Actions on a ticket's own page.
			if (ui.surface === "entry-action") {
				const wanted = ui.extensionId === "close" ? "closed" : "open";
				if (ui.entry.data.state === wanted) return { toast: { message: `Already ${wanted}`, type: "info" } };
				const ticket = await setState(ctx, ui.entry.id, wanted);
				return { toast: { message: `${ticket.title}: ${ticket.data.state}`, type: "success" }, refresh: true };
			}

			// The Support panel on a customer's page.
			const customerId = ui.entry.id;
			const input = ctx.input as { type: string; action_id?: string; value?: unknown; values?: Record<string, unknown> };
			if (input.type === "block_action" && input.action_id === "close" && typeof input.value === "string") {
				const ticket = await ctx.entries!.get("tickets", input.value);
				// The panel only closes this customer's tickets, whatever id the button carried.
				if (ticket?.customerId === customerId) await setState(ctx, ticket.id, "closed");
				return { ...(await supportPanel(ctx, customerId)), toast: { message: "Ticket closed", type: "success" } };
			}
			if (input.type === "form_submit" && input.action_id === "open") {
				const subject = String(input.values?.subject ?? "").trim();
				if (!subject) return { ...(await supportPanel(ctx, customerId)), toast: { message: "Add a subject", type: "error" } };
				await ctx.entries!.create!(
					"tickets",
					{ subject, state: "open", priority: String(input.values?.priority ?? "normal"), opened_at: new Date().toISOString() },
					{ customerId },
				);
				return { ...(await supportPanel(ctx, customerId)), toast: { message: "Ticket opened", type: "success" } };
			}
			return supportPanel(ctx, customerId);
		},
	},
} satisfies SandboxedPlugin;
