import { blocks, elements, type BlockInteraction, type Entry, type PluginContext, type SandboxedPlugin } from "@the-crm/core/plugin";

const NEXT: Record<string, string> = { requested: "validated", validated: "scheduled", scheduled: "completed" };
const OPEN = ["requested", "validated", "scheduled"];
const DONORS = ["NOS", "Vodafone", "DIGI", "NOWO", "Lycamobile", "Other"];

function nationalNumber(value: string): string {
	return value.replace(/[\s.-]/g, "").replace(/^(\+|00)351/, "");
}

function formatNumber(value: unknown): string {
	const n = String(value ?? "");
	return /^\d{9}$/.test(n) ? `${n.slice(0, 3)} ${n.slice(3, 6)} ${n.slice(6)}` : n;
}

function when(value: unknown): string {
	return typeof value === "string" && value ? value.slice(0, 16).replace("T", " ") : "not set";
}

/** Ports happen on working days: the next one after today, at the configured hour. */
async function nextWindow(ctx: PluginContext): Promise<string> {
	const hour = Number((await ctx.settings.get("windowHour")) ?? 6);
	const day = new Date();
	do day.setUTCDate(day.getUTCDate() + 1);
	while (day.getUTCDay() === 0 || day.getUTCDay() === 6);
	day.setUTCHours(hour, 0, 0, 0);
	return day.toISOString();
}

/**
 * Checks and fills in a request's fields. The hooks run it on everyone
 * else's writes; this plugin's own writes skip its hooks, so it calls it too.
 */
function prepare(data: Record<string, unknown>, previous: Record<string, unknown> | null): Record<string, unknown> | { cancel: true; reason: string } {
	const out = { ...data };
	const merged = { ...(previous ?? {}), ...data };
	if (typeof data.number === "string") {
		const n = nationalNumber(data.number);
		const kind = String(merged.kind ?? "mobile");
		if (kind === "mobile" ? !/^9[1236]\d{7}$/.test(n) : !/^[23]\d{8}$/.test(n)) {
			return { cancel: true, reason: `${data.number} is not a Portuguese ${kind === "mobile" ? "mobile" : "fixed"} number` };
		}
		out.number = n;
	}
	if (!previous && !merged.requested_at) out.requested_at = new Date().toISOString();
	if (merged.state === "completed" && !merged.completed_at) out.completed_at = new Date().toISOString();
	return out;
}

/** A completed port is a working line: add it to the customer's services, once. */
async function onCompleted(ctx: PluginContext, port: Entry): Promise<void> {
	if (port.data.state !== "completed" || !port.customerId || !(await ctx.schema!.get("services"))) return;
	const number = String(port.data.number);
	const { total } = await ctx.entries!.list("services", { customerId: port.customerId, filter: { number }, limit: 1 });
	if (total) return;
	await ctx.entries!.create!(
		"services",
		{
			number,
			kind: port.data.kind ?? "mobile",
			state: "active",
			tariff: (await ctx.settings.get("defaultTariff")) ?? null,
			activated_at: new Date().toISOString().slice(0, 10),
		},
		{ customerId: port.customerId },
	);
}

async function portsPanel(ctx: PluginContext, customerId: string) {
	const { items } = await ctx.entries!.list("port_requests", { customerId, sort: "requested_at", order: "desc", limit: 20 });
	const open = items.filter((p) => OPEN.includes(String(p.data.state)));
	return {
		blocks: [
			...(open.length
				? open.map((p) =>
						blocks.section(`${formatNumber(p.data.number)} from ${String(p.data.donor)} · ${String(p.data.state)}${p.data.window_at ? ` · window ${when(p.data.window_at)}` : ""}`, {
							blockId: `port-${p.id}`,
						}),
					)
				: [blocks.context(items.length ? `No port in progress; ${items.length} finished.` : "No portability requests.")]),
			blocks.divider(),
			blocks.form({
				blockId: "request",
				fields: [
					elements.textInput("number", "Number to bring", { placeholder: "912 345 678" }),
					elements.select(
						"donor",
						"From",
						DONORS.map((d) => ({ label: d, value: d })),
						{ initialValue: "NOS" },
					),
					elements.textInput("donor_account", "Account at the donor", { placeholder: "Optional" }),
				],
				submit: { label: "Request port-in", actionId: "request" },
			}),
		],
	};
}

async function widget(ctx: PluginContext) {
	const counts = await Promise.all(
		OPEN.map(async (state) => ({
			label: state[0]!.toUpperCase() + state.slice(1),
			value: (await ctx.entries!.list("port_requests", { filter: { state }, limit: 1 })).total,
		})),
	);
	return { blocks: [blocks.stats(counts)] };
}

export default {
	hooks: {
		"entry:beforeSave"(event) {
			if (event.collection !== "port_requests") return;
			return prepare(event.data, event.previous?.data ?? null);
		},
		async "entry:afterSave"(event, ctx) {
			if (event.collection === "port_requests" && event.changes.includes("state")) await onCompleted(ctx, event.entry);
		},
	},
	routes: {
		async admin(ctx) {
			const ui = ctx.ui;
			if (ui?.surface === "entry-alerts") {
				const { items } = await ctx.entries!.list("port_requests", { customerId: ui.entry.id, filter: { state: { in: OPEN } }, limit: 10 });
				return {
					alerts: items.slice(0, 2).map((p) => ({
						title: `Port-in of ${formatNumber(p.data.number)} ${p.data.state === "scheduled" ? `on ${when(p.data.window_at)} UTC` : "in progress"}`,
						description: `From ${String(p.data.donor)} · ${String(p.data.state)}`,
						tone: "info",
					})),
				};
			}
			if (!ui) {
				if ((ctx.input as BlockInteraction).page?.startsWith("widget:")) return widget(ctx);
				return { blocks: [blocks.context("Open a customer to see their portability requests.")] };
			}

			if (ui.surface === "entry-action") {
				const state = String(ui.entry.data.state);
				if (!OPEN.includes(state)) return { toast: { message: `This request is ${state}`, type: "info" } };
				if (ui.extensionId === "reject") {
					await ctx.entries!.update!("port_requests", ui.entry.id, { state: "rejected", rejection_reason: ui.entry.data.rejection_reason ?? "Refused by the donor operator" });
					return { toast: { message: "Request rejected", type: "success" }, refresh: true };
				}
				const next = NEXT[state]!;
				const data: Record<string, unknown> = { state: next };
				if (next === "scheduled" && !ui.entry.data.window_at) data.window_at = await nextWindow(ctx);
				const port = await ctx.entries!.update!("port_requests", ui.entry.id, prepare(data, ui.entry.data) as Record<string, unknown>);
				await onCompleted(ctx, port);
				const message = next === "scheduled" ? `Scheduled for ${when(port.data.window_at)} UTC` : next === "completed" ? "Ported: the line is now in the customer's services" : `Now ${next}`;
				return { toast: { message, type: "success" }, refresh: true };
			}

			const customerId = ui.entry.id;
			const input = ctx.input as { type: string; action_id?: string; values?: Record<string, unknown> };
			if (input.type === "form_submit" && input.action_id === "request") {
				const number = String(input.values?.number ?? "").trim();
				if (!number) return { ...(await portsPanel(ctx, customerId)), toast: { message: "Add the number to bring", type: "error" } };
				const donor = String(input.values?.donor ?? "Other");
				const data = prepare(
					{
						number,
						kind: /^[23]/.test(nationalNumber(number)) ? "fixed_voice" : "mobile",
						donor: DONORS.includes(donor) ? donor : "Other",
						donor_account: String(input.values?.donor_account ?? "").trim() || null,
						state: "requested",
					},
					null,
				);
				if ("cancel" in data) return { ...(await portsPanel(ctx, customerId)), toast: { message: String(data.reason), type: "error" } };
				await ctx.entries!.create!("port_requests", data, { customerId });
				return { ...(await portsPanel(ctx, customerId)), toast: { message: "Port-in requested", type: "success" } };
			}
			return portsPanel(ctx, customerId);
		},
	},
} satisfies SandboxedPlugin;
