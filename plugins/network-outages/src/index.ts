import { blocks, type BlockInteraction, type Entry, type PluginContext, type SandboxedPlugin } from "@the-crm/core/plugin";

const KINDS: Record<string, string> = { mobile: "mobile", fiber: "fiber", fixed_voice: "fixed voice", tv: "TV" };

function prefixes(value: unknown): string[] {
	return String(value ?? "")
		.split(/[\s,;]+/)
		.map((p) => p.trim().slice(0, 4))
		.filter((p) => /^\d{4}$/.test(p));
}

function when(value: unknown): string {
	return typeof value === "string" && value ? value.slice(0, 16).replace("T", " ") : "";
}

function services(outage: Entry): string[] {
	return Array.isArray(outage.data.services) ? outage.data.services.map(String) : [];
}

async function activeOutages(ctx: PluginContext): Promise<Entry[]> {
	return (await ctx.entries!.list("outages", { filter: { state: "active" }, sort: "started_at", order: "desc", limit: 100 })).items;
}

async function statusPanel(ctx: PluginContext, customer: Entry) {
	const postal = String(customer.data.postal_code ?? "");
	const prefix = postal.replace(/\D/g, "").slice(0, 4);
	if (prefix.length < 4) return { blocks: [blocks.context("Add the customer's postal code to check for outages where they are.")] };

	const hits = (await activeOutages(ctx)).filter((o) => prefixes(o.data.postal_prefixes).includes(prefix));
	if (!hits.length) return { blocks: [blocks.context(`No known outage at ${postal}.`)] };

	// Which of the customer's own services each outage touches, when the Lines & services plugin is there.
	let theirs: Set<string> | null = null;
	if (await ctx.schema!.get("services")) {
		const { items } = await ctx.entries!.list("services", { customerId: customer.id, filter: { state: "active" }, limit: 50 });
		theirs = new Set(items.map((s) => String(s.data.kind)));
	}
	return {
		blocks: hits.map((o) => {
			const affected = services(o);
			const touched = theirs ? affected.filter((k) => theirs!.has(k)) : affected;
			const parts = [
				touched.length ? `Affects their ${touched.map((k) => KINDS[k] ?? k).join(", ")}.` : theirs && affected.length ? "None of their active services is affected." : "",
				o.data.eta ? `Expected fix ${when(o.data.eta)} UTC.` : "No estimate yet.",
			];
			return blocks.banner({ title: o.title ?? "Outage", description: parts.filter(Boolean).join(" "), variant: touched.length || !theirs ? "error" : "default" });
		}),
	};
}

/** An outage where the customer lives is the first thing an agent should know. */
async function outageAlerts(ctx: PluginContext, customer: Entry) {
	const prefix = String(customer.data.postal_code ?? "").replace(/\D/g, "").slice(0, 4);
	if (prefix.length < 4) return [];
	const hits = (await activeOutages(ctx)).filter((o) => prefixes(o.data.postal_prefixes).includes(prefix));
	return hits.slice(0, 3).map((o) => ({
		title: o.title ?? "Network outage in their area",
		description: [services(o).map((k) => KINDS[k] ?? k).join(", "), o.data.eta ? `expected fix ${when(o.data.eta)} UTC` : "no estimate yet"].filter(Boolean).join(" · "),
		tone: "danger" as const,
	}));
}

export default {
	hooks: {
		"entry:beforeSave"(event) {
			if (event.collection !== "outages") return;
			const out = { ...event.data };
			if ("postal_prefixes" in event.data) {
				const list = [...new Set(prefixes(event.data.postal_prefixes))];
				if (!list.length) return { cancel: true, reason: "Add at least one 4-digit postal code prefix, such as 1050" };
				out.postal_prefixes = list.join(", ");
			}
			const merged = { ...(event.previous?.data ?? {}), ...out };
			if (event.isNew && !merged.started_at) out.started_at = new Date().toISOString();
			if (merged.state === "resolved" && !merged.resolved_at) out.resolved_at = new Date().toISOString();
			if (merged.state === "active" && merged.resolved_at) out.resolved_at = null;
			return out;
		},
	},
	routes: {
		async admin(ctx) {
			const ui = ctx.ui;
			if (ui?.surface === "entry-alerts") return { alerts: await outageAlerts(ctx, ui.entry) };
			if (ui?.surface === "entry-action") {
				if (ui.entry.data.state === "resolved") return { toast: { message: "Already resolved", type: "info" } };
				// This plugin's own writes skip its hooks, so it fills in resolved_at here too.
				await ctx.entries!.update!("outages", ui.entry.id, { state: "resolved", resolved_at: new Date().toISOString() });
				return { toast: { message: `${ui.entry.title ?? "Outage"} resolved`, type: "success" }, refresh: true };
			}
			if (ui) return statusPanel(ctx, ui.entry);

			if ((ctx.input as BlockInteraction).page?.startsWith("widget:")) {
				const active = await activeOutages(ctx);
				if (!active.length) return { blocks: [blocks.context("No active outages.")] };
				return {
					blocks: [
						blocks.stats([{ label: "Active outages", value: active.length }]),
						...active.slice(0, 4).map((o) => blocks.context(`${o.title ?? "Outage"}${o.data.area ? ` · ${String(o.data.area)}` : ""}`)),
					],
				};
			}
			return { blocks: [blocks.context("Open a customer to see the network status where they are.")] };
		},
	},
} satisfies SandboxedPlugin;
