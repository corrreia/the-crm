import type { SandboxedPlugin } from "@the-crm/core/plugin";

export default {
	hooks: {
		async "email:deliver"(event, ctx) {
			const apiKey = await ctx.settings.get<string>("apiKey");
			const from = event.message.from ?? (await ctx.settings.get<string>("from"));
			if (!apiKey || !from) throw new Error("Resend is not configured: set the API key and from address");
			const res = await ctx.http!.fetch("https://api.resend.com/emails", {
				method: "POST",
				headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
				body: JSON.stringify({
					from,
					to: [event.message.to],
					subject: event.message.subject,
					text: event.message.text,
					html: event.message.html,
					reply_to: event.message.replyTo,
				}),
			});
			if (!res.ok) throw new Error(`Resend refused the email: HTTP ${res.status} ${await res.text()}`);
		},
	},
} satisfies SandboxedPlugin;
