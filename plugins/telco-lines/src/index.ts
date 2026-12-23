import { blocks, elements, type BlockInteraction, type PluginContext, type SandboxedPlugin } from "@the-crm/core/plugin";

const KINDS: Record<string, string> = { mobile: "Mobile", fiber: "Fiber", fixed_voice: "Fixed voice", tv: "TV" };

/** Portuguese numbers without spaces or the +351 / 00351 prefix. */
function nationalNumber(value: string): string {
	return value.replace(/[\s.-]/g, "").replace(/^(\+|00)351/, "");
}

/** "912345678" → "912 345 678"; anything else as it is. */
function formatNumber(value: unknown): string {
	const n = String(value ?? "");
	return /^\d{9}$/.test(n) ? `${n.slice(0, 3)} ${n.slice(3, 6)} ${n.slice(6)}` : n;
}

/** SIM ICCIDs are 19 or 20 digits starting 89, with a Luhn check digit. */
function validIccid(value: string): boolean {
	if (!/^89\d{17,18}$/.test(value)) return false;
	let sum = 0;
	for (let i = 0; i < value.length; i++) {
		let d = Number(value[value.length - 1 - i]);
		if (i % 2 === 1) {
			d *= 2;
			if (d > 9) d -= 9;
		}
		sum += d;
	}
	return sum % 10 === 0;
}

/** In the workspace's currency and locale: €56,71 for a Portuguese operator, $56.71 for an American one. */
function money(workspace: { locale: string; currency: string }, value: unknown): string {
	return new Intl.NumberFormat(workspace.locale, { style: "currency", currency: workspace.currency }).format(Number(value ?? 0));
}

async function linesPanel(ctx: PluginContext, customerId: string) {
	const { items } = await ctx.entries!.list("services", { customerId, sort: "kind", limit: 50 });
	const live = items.filter((s) => s.data.state === "active");
	const monthly = live.reduce((sum, s) => sum + Number(s.data.monthly_fee ?? 0), 0);
	if (!items.length) return { blocks: [blocks.context("No services yet.")] };
	return {
		blocks: [
			blocks.fields([
				{ label: "Active", value: `${live.length} of ${items.length}` },
				{ label: "Monthly", value: money(ctx.workspace, monthly) },
			]),
			blocks.divider(),
			...items.map((s) => {
				const state = String(s.data.state);
				const detail = [KINDS[String(s.data.kind)] ?? s.data.kind, s.data.tariff, state === "active" ? null : state.replace("_", " ")].filter(Boolean).join(" · ");
				return blocks.section(`${formatNumber(s.data.number)} · ${detail}`, {
					blockId: `service-${s.id}`,
					...(state === "suspended" && { accessory: elements.button("reactivate", "Reactivate", { value: s.id, style: "secondary" }) }),
				});
			}),
		],
	};
}

async function setState(ctx: PluginContext, id: string, state: "active" | "suspended", reason?: string) {
	return ctx.entries!.update!("services", id, { state, suspended_reason: state === "suspended" ? (reason ?? "customer_request") : null });
}

async function widget(ctx: PluginContext) {
	const counts = await Promise.all(
		Object.entries(KINDS).map(async ([kind, label]) => ({
			label,
			value: (await ctx.entries!.list("services", { filter: { kind, state: "active" }, limit: 1 })).total,
		})),
	);
	const suspended = (await ctx.entries!.list("services", { filter: { state: "suspended" }, limit: 1 })).total;
	return {
		blocks: [
			// Four numbers do not fit side by side in a third-width widget: two by two.
			blocks.fields(counts.map((c) => ({ label: c.label, value: c.value.toLocaleString("en") }))),
			...(suspended ? [blocks.context(`${suspended} suspended`)] : []),
		],
	};
}

export default {
	hooks: {
		"entry:beforeSave"(event) {
			if (event.collection !== "services") return;
			const merged = { ...(event.previous?.data ?? {}), ...event.data };
			const out = { ...event.data };
			const kind = String(merged.kind ?? "");

			if (typeof event.data.number === "string" && (kind === "mobile" || kind === "fixed_voice")) {
				const n = nationalNumber(event.data.number);
				if (kind === "mobile" && !/^9[1236]\d{7}$/.test(n)) return { cancel: true, reason: `${event.data.number} is not a Portuguese mobile number (9 digits, starting 91, 92, 93 or 96)` };
				if (kind === "fixed_voice" && !/^[23]\d{8}$/.test(n)) return { cancel: true, reason: `${event.data.number} is not a Portuguese fixed number (9 digits, starting 2 or 3)` };
				out.number = n;
			}
			if (typeof event.data.iccid === "string" && event.data.iccid) {
				const iccid = event.data.iccid.replace(/\s/g, "");
				if (!validIccid(iccid)) return { cancel: true, reason: "The SIM ICCID is not valid: 19 or 20 digits starting 89, with a correct check digit" };
				out.iccid = iccid;
			}
			if (merged.state === "active" && !merged.activated_at) out.activated_at = new Date().toISOString().slice(0, 10);
			if (merged.state !== "suspended" && merged.suspended_reason) out.suspended_reason = null;
			return out;
		},
	},
	routes: {
		async "line-state"(ctx) {
			const { serviceId, state, reason } = ctx.input as { serviceId: string; state: "active" | "suspended"; reason?: string };
			const service = await ctx.entries!.get("services", serviceId);
			const current = String(service?.data.state);
			if (!service) throw Object.assign(new Error("No such service"), { status: 404 });
			if (state !== "active" && state !== "suspended") throw Object.assign(new Error("state must be active or suspended"), { status: 400 });
			if (current !== "active" && current !== "suspended") throw Object.assign(new Error(`A ${current.replace("_", " ")} service cannot change to ${state}`), { status: 409 });
			return current === state ? service : setState(ctx, serviceId, state, reason);
		},
		async admin(ctx) {
			const ui = ctx.ui;
			if (ui?.surface === "entry-alerts") {
				const { items } = await ctx.entries!.list("services", { customerId: ui.entry.id, filter: { state: "suspended" }, limit: 50 });
				if (!items.length) return { alerts: [] };
				const reasons = [...new Set(items.map((s) => String(s.data.suspended_reason ?? "no reason").replace(/_/g, " ")))];
				return {
					alerts: [
						{
							title: `${items.length} suspended line${items.length > 1 ? "s" : ""}`,
							description: `${items.slice(0, 3).map((s) => formatNumber(s.data.number)).join(", ")}${items.length > 3 ? "…" : ""} · ${reasons.join(", ")}`,
							tone: "warning",
						},
					],
				};
			}
			if (!ui) {
				const input = ctx.input as BlockInteraction;
				if (input.page?.startsWith("widget:")) return widget(ctx);
				return { blocks: [blocks.context("Open a customer to see their services.")] };
			}

			if (ui.surface === "entry-action") {
				const wanted = ui.extensionId === "suspend" ? "suspended" : "active";
				const current = String(ui.entry.data.state);
				if (current === wanted) return { toast: { message: `Already ${wanted}`, type: "info" } };
				if (current !== "active" && current !== "suspended") return { toast: { message: `A ${current.replace("_", " ")} service cannot be ${ui.extensionId}ed`, type: "error" } };
				const service = await setState(ctx, ui.entry.id, wanted);
				return { toast: { message: `${formatNumber(service.data.number)} ${wanted}`, type: "success" }, refresh: true };
			}

			const customerId = ui.entry.id;
			const input = ctx.input as { type: string; action_id?: string; value?: unknown };
			if (input.type === "block_action" && input.action_id === "reactivate" && typeof input.value === "string") {
				const service = await ctx.entries!.get("services", input.value);
				// Only this customer's lines, whatever id the button carried.
				if (service?.customerId === customerId && service.data.state === "suspended") await setState(ctx, service.id, "active");
				return { ...(await linesPanel(ctx, customerId)), toast: { message: "Line reactivated", type: "success" } };
			}
			return linesPanel(ctx, customerId);
		},
	},
} satisfies SandboxedPlugin;
