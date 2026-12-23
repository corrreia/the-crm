import type { EmailMessage } from "../plugins/types.js";

function escapeHtml(text: string): string {
	return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** The emails the CRM writes itself: a line, a button, and what to do if it was not for you. */
function withButton(to: string, subject: string, line: string, button: string, url: string, notes: string[]): EmailMessage {
	const small = notes.map((n) => `<p style="color:#6b7280;font-size:13px;margin:0 0 8px">${escapeHtml(n)}</p>`).join("");
	return {
		to,
		subject,
		text: [line, url, ...notes].join("\n\n"),
		html: `<!doctype html><html><body style="margin:0;padding:24px;font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;line-height:1.5;color:#111827">
<div style="max-width:480px;margin:0 auto">
<p style="margin:0 0 24px">${escapeHtml(line)}</p>
<p style="margin:0 0 24px"><a href="${escapeHtml(url)}" style="display:inline-block;background:#111827;color:#ffffff;text-decoration:none;padding:10px 20px;border-radius:8px">${escapeHtml(button)}</a></p>
${small}</div></body></html>`,
	};
}

export function signInEmail(to: string, workspace: string, url: string): EmailMessage {
	return withButton(to, `Sign in to ${workspace}`, `Here is your link to sign in to ${workspace}.`, "Sign in", url, [
		"It works once, for 15 minutes.",
		"If you didn't ask for it, ignore this email: nobody gets in without the link.",
	]);
}

export function inviteEmail(to: string, workspace: string, inviter: string, url: string): EmailMessage {
	return withButton(to, `Join ${workspace}`, `${inviter} invited you to ${workspace}.`, "Accept the invite", url, [
		"The link works once, for 7 days.",
		"If you weren't expecting this, you can ignore it.",
	]);
}

export function testEmail(to: string, workspace: string): EmailMessage {
	return { to, subject: `Test email from ${workspace}`, text: `Email works: ${workspace} can send from this address.` };
}
