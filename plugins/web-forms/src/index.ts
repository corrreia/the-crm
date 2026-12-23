import { blocks, type BlockInteraction, type SandboxedPlugin } from "@the-crm/core/plugin";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function field(input: Record<string, unknown>, ...names: string[]): string {
	for (const name of names) {
		const value = input[name];
		if (typeof value === "string" && value.trim()) return value.trim().slice(0, 2000);
	}
	return "";
}

function fail(message: string): never {
	throw Object.assign(new Error(message), { status: 400, code: "INVALID_SUBMISSION" });
}

export default {
	routes: {
		/** POST /api/plugins/web-forms/routes/submit: JSON or an HTML form. */
		async submit(ctx) {
			if (ctx.request.method !== "POST") fail("Use POST");
			const input = (ctx.input ?? {}) as Record<string, unknown>;
			// Honeypot: real people never fill a hidden field.
			if (field(input, "_gotcha", "website_url")) return { ok: true };
			const email = field(input, "email").toLowerCase();
			if (!EMAIL.test(email)) fail("A valid email is required");
			const name = field(input, "name", "full_name") || email;
			const message = field(input, "message", "body");
			const form = field(input, "form", "_form") || "default";

			// A malformed phone would fail the whole submission; keep the lead and drop the number.
			const phone = /^\+?[0-9 ().\/-]{3,40}$/.test(field(input, "phone")) ? field(input, "phone") : "";
			const company = field(input, "company");
			const lifecycle = (await ctx.settings.get("lifecycle")) ?? "lead";
			let customerId: string | undefined;
			let created = false;
			if (company) {
				// A person at a company: the company is the customer, the person its contact.
				const contact = (await ctx.entries!.list("contacts", { filter: { email }, limit: 1 })).items[0];
				customerId = contact?.customerId ?? undefined;
				if (!customerId) {
					customerId = (await ctx.entries!.create!("customers", { name: company, kind: "company", lifecycle })).id;
					await ctx.entries!.create!("contacts", { name, email, ...(phone ? { phone } : {}), primary: true }, { customerId });
					created = true;
				}
			} else {
				customerId = (await ctx.entries!.list("customers", { filter: { email }, limit: 1 })).items[0]?.id;
				if (!customerId) {
					customerId = (await ctx.entries!.create!("customers", { name, email, kind: "person", lifecycle, ...(phone ? { phone } : {}) })).id;
					created = true;
				}
			}
			const customer = { id: customerId };
			const at = new Date().toISOString();
			const page = ctx.request.headers.referer ?? "";
			await ctx.entries!.create!(
				"notes",
				{ subject: `Form: ${form}`, kind: "note", occurred_at: at, body: [message, page && `Sent from ${page}`].filter(Boolean).join("\n\n") || null },
				{ customerId: customer.id },
			);
			await ctx.storage.submissions!.put(`${at}:${customer.id}`, { at, email, name, form, customerId: customer.id, created });

			const redirect = await ctx.settings.get<string>("redirect");
			// Nothing about the customer: anyone can ask, and an id tells since when they exist.
			return { ok: true, ...(redirect ? { redirect } : {}) };
		},

		async admin(ctx) {
			const interaction = ctx.input as BlockInteraction;
			const widget = interaction.page?.startsWith("widget:");
			const { items } = await ctx.storage.submissions!.query({ orderBy: { field: "at", direction: "desc" }, limit: widget ? 5 : 50 });
			const total = await ctx.storage.submissions!.count();
			const table = blocks.table({
				columns: [
					{ key: "at", label: "When", format: "relative_time" },
					{ key: "who", label: "From" },
					{ key: "form", label: "Form" },
					{ key: "new", label: "", format: "badge" },
				],
				rows: items.map(({ data }) => ({
					at: String(data.at),
					who: `${data.name} <${data.email}>`,
					form: String(data.form),
					new: data.created ? "new customer" : "",
				})),
				pageActionId: "page",
				emptyText: "No submissions yet.",
			});
			if (widget) return { blocks: [blocks.stats([{ label: "Submissions", value: total }]), table] };
			const endpoint = `${new URL(ctx.request.url).origin}/api/plugins/web-forms/routes/submit`;
			return {
				blocks: [
					blocks.header("Web forms"),
					blocks.section("Point any form on your site at this address. Fields: name, email, phone, company, message, and an optional form name. A hidden _gotcha field catches bots."),
					blocks.code({ code: `<form method="post" action="${endpoint}">`, language: "bash" }),
					blocks.stats([{ label: "Submissions", value: total }]),
					table,
				],
			};
		},
	},
} satisfies SandboxedPlugin;
