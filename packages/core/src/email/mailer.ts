import { CrmError, one, type Row } from "../db/driver.js";
import type { InvocationScope } from "../plugins/context.js";
import type { InstalledPlugin } from "../plugins/manager.js";
import type { EmailAddress, EmailMessage } from "../plugins/types.js";
import type { WorkspaceRuntime } from "../workspace/runtime.js";
import { isRecord, nowIso, ulid } from "../util.js";

/** The deployment's own way to send. On Cloudflare, a `send_email` binding. */
export interface EmailTransport {
	id: string;
	label: string;
	/** What to send from until somebody adds an address. */
	from: string | null;
	send(message: { to: string; from: EmailAddress; replyTo?: string; subject: string; text: string; html?: string }): Promise<void>;
}

/** An address the workspace sends from, and the name people see. */
export interface Sender extends EmailAddress {
	id: string;
	replyTo: string | null;
	isDefault: boolean;
}

const EMAIL = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;
/** How Cloudflare says a domain is not set up for sending. */
const UNKNOWN_SENDER = new Set(["E_SENDER_NOT_VERIFIED", "E_SENDER_DOMAIN_NOT_AVAILABLE"]);
const DELIVER = "email:deliver";
const DELIVER_TIMEOUT_MS = 15_000;

const invalid = (path: string, message: string) => new CrmError("VALIDATION_ERROR", message, 400, { issues: [{ path, message }] });
const notConfigured = (message = "Email is not set up: see Settings → Email") => new CrmError("EMAIL_NOT_CONFIGURED", message, 503);

function hydrate(row: Row): Sender {
	return { id: String(row.id), email: String(row.email), name: String(row.name), replyTo: row.reply_to == null ? null : String(row.reply_to), isDefault: Number(row.is_default) === 1 };
}

/** "Billing <billing@acme.com>", for transports that take one string. */
export function formatAddress({ name, email }: EmailAddress): string {
	return name ? `"${name.replace(/["\\]/g, "")}" <${email}>` : email;
}

/**
 * Who the workspace's email is from, and how it leaves. The host picks the
 * sender: a plugin may only name one an admin gave it.
 */
export class Mailer {
	constructor(
		private readonly rt: WorkspaceRuntime,
		private readonly builtin: EmailTransport | null,
	) {}

	// ── Transport ──

	private transport(): { builtin: EmailTransport } | { plugin: InstalledPlugin } | null {
		const chosen = this.rt.meta(`provider:${DELIVER}`);
		if (this.builtin && chosen === this.builtin.id) return { builtin: this.builtin };
		// A plugin somebody installed to send email wins over the deployment's own way, unless an admin chose.
		const plugin = this.rt.plugins.provider(DELIVER);
		if (plugin) return { plugin };
		return this.builtin ? { builtin: this.builtin } : null;
	}

	// ── Senders ──

	senders(): Sender[] {
		return this.rt.db.all(`SELECT * FROM _crm_senders ORDER BY is_default DESC, email`).map(hydrate);
	}

	private requireSender(id: string): Sender {
		const row = one(this.rt.db, `SELECT * FROM _crm_senders WHERE id = ?`, [id]);
		if (!row) throw new CrmError("NOT_FOUND", "No such sender", 404);
		return hydrate(row);
	}

	addSender(input: Record<string, unknown>): Sender {
		const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
		if (!EMAIL.test(email)) throw invalid("email", "Invalid email");
		if (!this.transport()) throw new CrmError("EMAIL_NOT_CONFIGURED", "Set up a way to send email first", 409);
		if (one(this.rt.db, `SELECT 1 AS yes FROM _crm_senders WHERE email = ?`, [email])) throw invalid("email", "This address is already here");
		const { name, replyTo } = this.senderFields(input);
		const id = ulid();
		// The first one is what everything sends from until somebody says otherwise.
		const first = this.senders().length === 0;
		this.rt.db.run(`INSERT INTO _crm_senders (id, email, name, reply_to, is_default, created_at) VALUES (?, ?, ?, ?, ?, ?)`, [id, email, name ?? "", replyTo ?? null, first ? 1 : 0, nowIso(this.rt.now)]);
		return this.requireSender(id);
	}

	updateSender(id: string, input: Record<string, unknown>): Sender {
		const sender = this.requireSender(id);
		const { name = sender.name, replyTo = sender.replyTo } = this.senderFields(input);
		this.rt.db.transaction(() => {
			this.rt.db.run(`UPDATE _crm_senders SET name = ?, reply_to = ? WHERE id = ?`, [name, replyTo, id]);
			if (input.isDefault === true) this.rt.db.run(`UPDATE _crm_senders SET is_default = (id = ?)`, [id]);
		});
		return this.requireSender(id);
	}

	removeSender(id: string): void {
		const sender = this.requireSender(id);
		this.rt.db.transaction(() => {
			this.rt.db.run(`DELETE FROM _crm_plugin_senders WHERE sender_id = ?`, [id]);
			this.rt.db.run(`DELETE FROM _crm_senders WHERE id = ?`, [id]);
			if (sender.isDefault) this.rt.db.run(`UPDATE _crm_senders SET is_default = 1 WHERE id = (SELECT id FROM _crm_senders ORDER BY created_at, id LIMIT 1)`);
		});
	}

	private senderFields(input: Record<string, unknown>): { name?: string; replyTo?: string | null } {
		const out: { name?: string; replyTo?: string | null } = {};
		if (input.name !== undefined) {
			const name = typeof input.name === "string" ? input.name.trim() : "";
			if (name.length > 100 || /[\r\n]/.test(name)) throw invalid("name", "Up to 100 characters, on one line");
			out.name = name;
		}
		if (input.replyTo !== undefined) {
			const replyTo = typeof input.replyTo === "string" ? input.replyTo.trim() : "";
			if (replyTo && !EMAIL.test(replyTo)) throw invalid("replyTo", "Invalid email");
			out.replyTo = replyTo || null;
		}
		return out;
	}

	/** What the workspace sends as when nothing says otherwise. */
	private defaultSender(transport: NonNullable<ReturnType<Mailer["transport"]>>): EmailAddress & { replyTo?: string | null } | null {
		const builtin = "builtin" in transport ? transport.builtin : null;
		const sender = this.senders().find((s) => s.isDefault);
		if (sender) return sender;
		return builtin?.from ? { email: builtin.from, name: this.rt.workspaceName() } : null;
	}

	// ── Plugins' senders ──

	/** The addresses a plugin may send from: the ones an admin gave it, else the workspace's default. The first is its own default. */
	pluginSenders(pluginId: string): EmailAddress[] {
		const given = this.givenTo(pluginId);
		if (given.length) return given.map(({ email, name }) => ({ email, name }));
		const transport = this.transport();
		const fallback = transport && this.defaultSender(transport);
		return fallback ? [{ email: fallback.email, name: fallback.name }] : [];
	}

	private givenTo(pluginId: string): Sender[] {
		return this.rt.db
			.all(`SELECT s.* FROM _crm_plugin_senders p JOIN _crm_senders s ON s.id = p.sender_id WHERE p.plugin_id = ? ORDER BY p.position`, [pluginId])
			.map(hydrate);
	}

	private setPluginSenders(pluginId: string, ids: unknown): void {
		const plugin = this.rt.plugins.require(pluginId);
		if (!plugin.manifest.capabilities.includes("email:send")) throw invalid("plugins", `${pluginId} does not send email`);
		if (!Array.isArray(ids)) throw invalid("plugins", "Give each plugin a list of sender ids");
		const senders = [...new Set(ids.map(String))].map((id) => this.requireSender(id));
		this.rt.db.run(`DELETE FROM _crm_plugin_senders WHERE plugin_id = ?`, [pluginId]);
		senders.forEach((s, i) => this.rt.db.run(`INSERT INTO _crm_plugin_senders (plugin_id, sender_id, position) VALUES (?, ?, ?)`, [pluginId, s.id, i]));
	}

	// ── Settings ──

	/** Whether an email sent now would have a way out and an address to be from. */
	ready(): boolean {
		const transport = this.transport();
		// A plugin may bring its own address, as Resend's settings do.
		return !!transport && ("plugin" in transport || !!this.defaultSender(transport));
	}

	overview() {
		const transport = this.transport();
		const from = transport && this.defaultSender(transport);
		const { plugins } = this.rt;
		return {
			ready: this.ready(),
			provider: transport ? ("builtin" in transport ? transport.builtin.id : transport.plugin.manifest.id) : null,
			providers: [
				...(this.builtin ? [{ id: this.builtin.id, label: this.builtin.label, builtin: true }] : []),
				...plugins.providers(DELIVER).map((p) => ({ id: p.manifest.id, label: p.manifest.name, builtin: false })),
			],
			from: from ? { email: from.email, name: from.name } : null,
			senders: this.senders(),
			plugins: plugins
				.active()
				.filter((p) => p.manifest.capabilities.includes("email:send"))
				.map((p) => ({ id: p.manifest.id, name: p.manifest.name, senders: this.givenTo(p.manifest.id).map((s) => s.id) })),
		};
	}

	update(patch: Record<string, unknown>): void {
		this.rt.db.transaction(() => {
			if (patch.provider !== undefined) {
				if (this.builtin && patch.provider === this.builtin.id) this.rt.setMeta(`provider:${DELIVER}`, this.builtin.id);
				else this.rt.plugins.setProvider(DELIVER, patch.provider === null ? null : String(patch.provider));
			}
			if (patch.plugins !== undefined) {
				if (!isRecord(patch.plugins)) throw invalid("plugins", "plugins must be an object");
				for (const [id, ids] of Object.entries(patch.plugins)) this.setPluginSenders(id, ids);
			}
		});
	}

	// ── Sending ──

	/**
	 * An email from a plugin or a person: hooks may change or stop it, and it
	 * is logged on its customer. `pluginId` limits who it can be from.
	 */
	async send(message: EmailMessage, scope: InvocationScope, pluginId?: string): Promise<void> {
		check(message);
		const transport = this.transport();
		if (!transport) throw notConfigured();
		const from = this.resolve(message.from, transport, pluginId);
		const draft: EmailMessage = {
			to: message.to,
			subject: message.subject,
			text: message.text,
			html: message.html,
			from: from ? formatAddress(from) : undefined,
			replyTo: message.replyTo ?? from?.replyTo ?? undefined,
			customerId: message.customerId,
		};
		const changed = await this.rt.entries.runBefore<"email:beforeSend", EmailMessage>("email:beforeSend", { message: draft, origin: scope.origin }, "message", scope);
		check(changed);
		// A hook may rewrite the email, not who it is from.
		const final = { ...changed, from: draft.from };
		await this.deliver(transport, final, from, scope);
		await this.logOnCustomer(final, scope);
		const provider = "builtin" in transport ? transport.builtin.id : transport.plugin.manifest.id;
		this.rt.db.transaction(() => this.rt.outbox.enqueue("email:afterSend", { message: final, provider, origin: scope.origin }, scope));
	}

	/**
	 * An email from the CRM itself, such as a sign-in link. No hook sees it,
	 * and the deployment's transport carries it whenever it can: whoever
	 * reads the link gets in.
	 */
	async sendOwn(message: EmailMessage): Promise<void> {
		check(message);
		const builtin = this.builtin && { builtin: this.builtin };
		const transport = builtin && this.defaultSender(builtin) ? builtin : this.transport();
		if (!transport) throw notConfigured();
		await this.deliver(transport, message, this.defaultSender(transport), { origin: { source: "system" }, depth: 0 });
	}

	/** Send a test from one sender, through the transport in use. */
	async sendTest(message: EmailMessage, senderId: string | null): Promise<void> {
		const transport = this.transport();
		if (!transport) throw notConfigured();
		const from = senderId ? this.requireSender(senderId) : this.defaultSender(transport);
		await this.deliver(transport, message, from, { origin: { source: "system" }, depth: 0 });
	}

	private resolve(wanted: string | undefined, transport: NonNullable<ReturnType<Mailer["transport"]>>, pluginId?: string): (EmailAddress & { replyTo?: string | null }) | null {
		const mayUse = pluginId === undefined ? this.senders() : this.givenTo(pluginId);
		const fallback = this.defaultSender(transport);
		if (!wanted) return pluginId === undefined ? fallback : (mayUse[0] ?? fallback);
		const email = (/<([^<>]+)>\s*$/.exec(wanted)?.[1] ?? wanted).trim().toLowerCase();
		const found = mayUse.find((s) => s.email === email) ?? (!mayUse.length && fallback?.email === email ? fallback : undefined);
		if (!found) throw new CrmError("SENDER_NOT_ALLOWED", `${pluginId ? `Plugin ${pluginId}` : "This workspace"} may not send from ${email.slice(0, 200)}; an admin decides in Settings → Email`, 403);
		return found;
	}

	private async deliver(transport: NonNullable<ReturnType<Mailer["transport"]>>, message: EmailMessage, from: (EmailAddress & { replyTo?: string | null }) | null, scope: InvocationScope): Promise<void> {
		const replyTo = message.replyTo ?? from?.replyTo ?? undefined;
		if ("plugin" in transport) {
			const { plugin } = transport;
			const hook = plugin.manifest.hooks.find((h) => h.name === DELIVER);
			const event = { message: { ...message, replyTo, from: from ? formatAddress(from) : undefined } };
			await this.rt.plugins.invoke(plugin, DELIVER, event, scope, hook?.timeout ?? DELIVER_TIMEOUT_MS);
			return;
		}
		const { builtin } = transport;
		if (!from) throw notConfigured("Add an address to send from in Settings → Email");
		try {
			await builtin.send({ to: message.to, from: { email: from.email, name: from.name }, replyTo, subject: message.subject, text: message.text, html: message.html });
		} catch (error) {
			this.rt.log({ level: "error", message: `${builtin.label} refused an email`, data: String(error) });
			if (UNKNOWN_SENDER.has(String((error as { code?: unknown } | null)?.code))) {
				throw new CrmError("SENDER_NOT_READY", `${builtin.label} can't send from ${from.email} yet: set up the domain ${from.email.slice(from.email.lastIndexOf("@") + 1)} there first`, 409);
			}
			throw new CrmError("EMAIL_FAILED", `${builtin.label} did not accept the email`, 502);
		}
	}

	/** Kept on the customer's record when the workspace still has the template's notes; fields it removed are left out. */
	private async logOnCustomer(message: EmailMessage, scope: InvocationScope): Promise<void> {
		const notes = this.rt.schema.get("notes");
		const has = (slug: string) => notes?.fields.some((f) => f.slug === slug) ?? false;
		if (!message.customerId || notes?.scope !== "child" || !has("subject")) return;
		const kind = notes.fields.find((f) => f.slug === "kind");
		const data: Record<string, unknown> = { subject: message.subject.slice(0, 500) };
		if (has("body")) data.body = message.text;
		if (has("occurred_at")) data.occurred_at = nowIso(this.rt.now);
		if (kind?.options?.includes("email")) data.kind = "email";
		await this.rt.entries
			.create("notes", { data, customerId: message.customerId }, scope)
			.catch((error) => this.rt.log({ level: "warn", message: "Could not log the email as a note", data: String(error) }));
	}
}

function check(message: EmailMessage): void {
	if (!isRecord(message)) throw new CrmError("VALIDATION_ERROR", "Email must be an object");
	const text = (key: "html" | "from" | "replyTo") => {
		if (message[key] != null && typeof message[key] !== "string") throw invalid(key, `${key} must be text`);
	};
	if (typeof message.to !== "string" || !EMAIL.test(message.to)) throw invalid("to", "Email needs a valid recipient");
	if (typeof message.subject !== "string" || !message.subject.trim() || /[\r\n]/.test(message.subject)) throw invalid("subject", "Email needs a subject, on one line");
	if (typeof message.text !== "string") throw invalid("text", "Email needs a text body");
	text("html");
	text("from");
	text("replyTo");
	if (message.replyTo && !EMAIL.test(message.replyTo)) throw invalid("replyTo", "Invalid email");
}
