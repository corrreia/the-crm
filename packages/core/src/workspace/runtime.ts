import type { CodeRunner } from "../api/codemode.js";
import { Auth, ROLE, type User } from "../auth/auth.js";
import { RateLimiter } from "../auth/limiter.js";
import { OAuth } from "../auth/oauth.js";
import { People } from "../auth/people.js";
import type { CustomerRequest, CustomerResponse, IndexOp } from "../customer/runtime.js";
import { CrmError, one, type SqlDriver } from "../db/driver.js";
import { migrate, WORKSPACE_MIGRATIONS } from "../db/migrations.js";
import { type EmailTransport, Mailer } from "../email/mailer.js";
import { Outbox } from "../events/outbox.js";
import { Files, type FileStore } from "../files/files.js";
import { nextRun } from "../plugins/cron.js";
import { PluginManager } from "../plugins/manager.js";
import { SecretBox } from "../plugins/secrets.js";
import type { SandboxRunner } from "../plugins/sandbox.js";
import type { CatalogEntry } from "../plugins/types.js";
import { DEFAULT_TEMPLATE, TEMPLATES, type WorkspaceTemplate } from "../schema/defaults.js";
import { SchemaRegistry } from "../schema/registry.js";
import { isRecord, nowIso, parseJson } from "../util.js";
import { EntryService } from "./entries.js";

/** Durable Object SQLite storage limit per object. */
export const STORAGE_LIMIT_BYTES = 10 * 1024 ** 3;

export interface LogEntry {
	level: "debug" | "info" | "warn" | "error";
	message: string;
	plugin?: string;
	data?: unknown;
}

/** How the directory reaches one customer's object. */
export interface CustomerClient {
	exec(request: CustomerRequest): Promise<CustomerResponse>;
}

export interface WorkspaceOptions {
	db: SqlDriver;
	customers: (customerId: string) => CustomerClient;
	/** Plugins this deployment offers: native code and bundled sandboxed ones. */
	catalog?: CatalogEntry[];
	/** What a new workspace can start from. Defaults to the core's templates. */
	templates?: WorkspaceTemplate[];
	/** Runs sandboxed plugins. Without one, only native plugins can be installed. */
	sandbox?: SandboxRunner | null;
	/** Runs the code assistants write. Without one, they get every tool separately. */
	codeRunner?: CodeRunner | null;
	/** Encrypts plugins' secret settings: `crm_enc_v1_…`, or several, comma-separated, newest first. */
	encryptionKey?: string;
	/** The deployment's way to send email. Without one, a plugin has to. */
	email?: EmailTransport | null;
	/** Keeps the bytes of `file` fields. Without one, files can't be uploaded. */
	files?: FileStore | null;
	/** Accounts from elsewhere people can sign in with, for the app to offer. */
	providers?: Array<{ id: string; label: string }>;
	/** Cloudflare Access signs people in, so the workspace's own ways are off. */
	access?: boolean;
	/** Sign a person out everywhere. */
	endSessions?: (userId: string) => Promise<void>;
	/** Outbound fetch for plugins' ctx.http. */
	fetch?: typeof fetch;
	now?: () => number;
	logger?: (entry: LogEntry) => void;
	/** Ask the host to call `tick()` at (or after) this time. */
	onWake?: (at: number) => void;
}

export interface Settings {
	name: string;
	timezone: string;
	/** ISO 4217 code of every money field. */
	currency: string;
	/** BCP 47 locale numbers, amounts and month names are written in. */
	locale: string;
	dateFormat: string;
}

const DATE_FORMATS = ["DD/MM/YYYY", "MM/DD/YYYY", "YYYY-MM-DD", "DD.MM.YYYY", "DD-MM-YYYY"];
/** Workspaces made before stored date-fns style patterns. */
const OLD_DATE_FORMATS: Record<string, string> = { "dd/MM/yyyy": "DD/MM/YYYY", "MM/dd/yyyy": "MM/DD/YYYY", "yyyy-MM-dd": "YYYY-MM-DD", "dd.MM.yyyy": "DD.MM.YYYY" };

/**
 * One business's directory: schema, people, plugins, and the index of its
 * customers. On Cloudflare a Durable Object holds exactly one of these; each
 * customer's data lives in its own object, reached through `customers`.
 */
export class WorkspaceRuntime {
	readonly db: SqlDriver;
	readonly schema: SchemaRegistry;
	readonly auth: Auth;
	readonly oauth: OAuth;
	readonly people: People;
	readonly providers: Array<{ id: string; label: string }>;
	readonly access: boolean;
	readonly endSessions: (userId: string) => Promise<void>;
	/** Slows down guessing and flooding on what anyone can call. */
	readonly limiter: RateLimiter;
	readonly mailer: Mailer;
	readonly plugins: PluginManager;
	readonly secrets: SecretBox;
	readonly codeRunner: CodeRunner | null;
	readonly templates: WorkspaceTemplate[];
	readonly outbox: Outbox;
	readonly entries: EntryService;
	readonly files: Files;
	readonly customers: (customerId: string) => CustomerClient;
	readonly now: () => number;
	private readonly fetchImpl: typeof fetch;
	private readonly logger: NonNullable<WorkspaceOptions["logger"]>;
	private readonly onWake?: (at: number) => void;

	constructor(options: WorkspaceOptions) {
		this.db = options.db;
		this.customers = options.customers;
		this.now = options.now ?? Date.now;
		this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
		this.logger = options.logger ?? ((entry) => console.log(JSON.stringify(entry)));
		this.onWake = options.onWake;
		migrate(this.db, WORKSPACE_MIGRATIONS);
		this.secrets = new SecretBox(options.encryptionKey);
		this.schema = new SchemaRegistry(this.db, this.now);
		this.auth = new Auth(this.db, this.now);
		this.oauth = new OAuth(this.db, this.now);
		this.people = new People(this);
		this.access = options.access ?? false;
		this.providers = this.access ? [] : (options.providers ?? []);
		this.endSessions = options.endSessions ?? (async () => {});
		this.limiter = new RateLimiter(60, this.now);
		this.mailer = new Mailer(this, options.email ?? null);
		this.templates = options.templates ?? TEMPLATES;
		this.plugins = new PluginManager(this, options.catalog ?? [], options.sandbox ?? null);
		this.codeRunner = options.codeRunner ?? null;
		this.outbox = new Outbox(this);
		this.files = new Files(this, options.files ?? null);
		this.entries = new EntryService(this);
		// A migration can change the schema; the directory's tables must follow before anything reads them.
		if (this.meta("tables_version") !== String(this.schema.version()) && this.schema.list().length) this.entries.syncTables();
		if (this.isProvisioned()) this.plugins.syncNative();
	}

	log(entry: LogEntry): void {
		this.logger(entry);
	}

	fetch(url: string, init?: RequestInit): Promise<Response> {
		return this.fetchImpl(url, init);
	}

	requestWake(at: number): void {
		this.onWake?.(at);
	}

	// ── Workspace ──

	meta(key: string): string | null {
		const row = one(this.db, `SELECT value FROM _crm_meta WHERE key = ?`, [key]);
		return row ? String(row.value) : null;
	}

	setMeta(key: string, value: string): void {
		this.db.run(`INSERT INTO _crm_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`, [key, value]);
	}

	isProvisioned(): boolean {
		return this.meta("provisioned_at") !== null;
	}

	workspaceName(): string {
		return this.settings().name;
	}

	/** What plugins know about the workspace, so they write amounts and dates the way it does. */
	workspaceInfo(): { name: string; currency: string; locale: string; timezone: string } {
		const { name, currency, locale, timezone } = this.settings();
		return { name, currency, locale, timezone };
	}

	settings(): Settings {
		// Workspaces made before the rename stored the name as "title".
		const stored = parseJson<Partial<Settings> & { title?: string }>(this.meta("settings"), {});
		return {
			name: stored.name ?? stored.title ?? "Workspace",
			timezone: stored.timezone ?? "UTC",
			currency: stored.currency ?? "EUR",
			locale: stored.locale ?? "en-GB",
			dateFormat: DATE_FORMATS.find((f) => f === (OLD_DATE_FORMATS[stored.dateFormat ?? ""] ?? stored.dateFormat)) ?? "DD/MM/YYYY",
		};
	}

	updateSettings(patch: unknown): Settings {
		if (!isRecord(patch)) throw new CrmError("VALIDATION_ERROR", "Settings must be an object");
		const next: Settings = { ...this.settings() };
		const bad = (path: string, message: string) => new CrmError("VALIDATION_ERROR", message, 400, { issues: [{ path, message }] });
		if (patch.name !== undefined) {
			if (typeof patch.name !== "string" || !patch.name.trim()) throw bad("name", "Required");
			next.name = patch.name.trim().slice(0, 200);
		}
		if (patch.timezone !== undefined) {
			try {
				new Intl.DateTimeFormat("en", { timeZone: String(patch.timezone) });
			} catch {
				throw bad("timezone", "Unknown timezone");
			}
			next.timezone = String(patch.timezone);
		}
		if (patch.currency !== undefined) {
			if (typeof patch.currency !== "string" || !/^[A-Z]{3}$/.test(patch.currency)) throw bad("currency", "Use a three-letter currency code");
			next.currency = patch.currency;
		}
		if (patch.locale !== undefined) {
			const locale = typeof patch.locale === "string" ? patch.locale.trim() : "";
			if (!/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(locale) || !Intl.NumberFormat.supportedLocalesOf([locale]).length) throw bad("locale", "Use a language tag such as en-GB or pt-PT");
			next.locale = locale;
		}
		if (patch.dateFormat !== undefined) {
			if (typeof patch.dateFormat !== "string" || !DATE_FORMATS.includes(patch.dateFormat)) throw bad("dateFormat", `One of ${DATE_FORMATS.join(", ")}`);
			next.dateFormat = patch.dateFormat;
		}
		this.setMeta("settings", JSON.stringify(next));
		return this.settings();
	}

	/**
	 * Create the workspace from a template: its collections and the first admin,
	 * then the template's plugins and the catalog's auto-install ones.
	 */
	async provision(input: { name: string; owner: { email: string; name: string }; template?: string }): Promise<User> {
		if (this.isProvisioned()) throw new CrmError("ALREADY_SET_UP", "This workspace is already set up", 409);
		if (typeof input.name !== "string" || !input.name.trim()) throw new CrmError("VALIDATION_ERROR", "Workspace name is required");
		const template = this.templates.find((t) => t.id === (input.template ?? DEFAULT_TEMPLATE));
		if (!template) throw new CrmError("VALIDATION_ERROR", `Unknown template; use one of ${this.templates.map((t) => t.id).join(", ")}`);
		const user = this.db.transaction(() => {
			this.schema.seed(template.collections);
			this.entries.syncTables();
			this.setMeta("settings", JSON.stringify({ name: input.name.trim().slice(0, 200) }));
			const admin = this.auth.create({ ...input.owner, role: ROLE.ADMIN });
			this.setMeta("provisioned_at", nowIso(this.now));
			return admin;
		});
		const auto = this.plugins.catalog().filter((p) => p.autoInstall).map((p) => p.manifest.id);
		for (const id of new Set([...(template.plugins ?? []), ...auto])) {
			try {
				await this.plugins.install({ id });
			} catch (error) {
				this.log({ level: "error", message: `Auto-install of ${id} failed`, data: String(error) });
			}
		}
		return user;
	}

	/**
	 * Every schema change goes through here: the directory's tables follow in
	 * the same transaction, so one SQLite refuses leaves no trace.
	 */
	changeSchema<T>(change: () => T): T {
		try {
			return this.db.transaction(() => {
				const result = change();
				this.entries.syncTables();
				return result;
			});
		} catch (error) {
			this.schema.invalidate();
			throw error;
		}
	}

	applyIndexOps(ops: IndexOp[]): void {
		this.entries.applyIndexOps(ops);
	}

	usage(): { bytes: number | null; limitBytes: number } {
		return { bytes: this.db.sizeBytes?.() ?? null, limitBytes: STORAGE_LIMIT_BYTES };
	}

	// ── Scheduled work ──

	/**
	 * Run due cron tasks and deliver due events. Returns when the host
	 * should call again, or null when nothing is scheduled.
	 */
	async tick(): Promise<number | null> {
		await this.runDueCron();
		await this.outbox.drain();
		await this.files.sweep();
		return this.nextWake();
	}

	nextWake(): number | null {
		const cron = one(this.db, `SELECT MIN(next_run_at) AS t FROM _crm_cron`)?.t;
		const times = [cron == null ? null : Number(cron), this.outbox.nextDue(), this.files.nextDue()].filter((t): t is number => t !== null);
		return times.length ? Math.min(...times) : null;
	}

	private async runDueCron(): Promise<void> {
		const now = this.now();
		const due = this.db.all(`SELECT * FROM _crm_cron WHERE next_run_at <= ? ORDER BY next_run_at LIMIT 50`, [now]);
		await Promise.all(
			due.map(async (row) => {
				const pluginId = String(row.plugin_id);
				const name = String(row.name);
				const schedule = String(row.schedule);
				// Advance first, so a failing task waits for its next slot instead of spinning.
				let next: number | null = null;
				try {
					next = nextRun(schedule, now);
				} catch {
					next = null;
				}
				if (next === null) this.db.run(`DELETE FROM _crm_cron WHERE plugin_id = ? AND name = ?`, [pluginId, name]);
				else this.db.run(`UPDATE _crm_cron SET next_run_at = ?, last_run_at = ? WHERE plugin_id = ? AND name = ?`, [next, now, pluginId, name]);

				const plugin = this.plugins.active().find((p) => p.manifest.id === pluginId);
				const hook = plugin?.manifest.hooks.find((h) => h.name === "cron");
				if (!plugin || !hook) return;
				try {
					await this.plugins.invoke(
						plugin,
						"cron",
						{ name, data: parseJson(row.data, {}), scheduledAt: new Date(Number(row.next_run_at)).toISOString() },
						{ origin: { source: "system" }, depth: 0 },
						hook.timeout ?? 30_000,
					);
				} catch (error) {
					this.log({ level: "error", plugin: pluginId, message: `cron "${name}" failed`, data: String(error) });
				}
			}),
		);
	}
}
