import { one, type SqlValue } from "../db/driver.js";
import type { InvocationScope } from "../plugins/context.js";
import type { AfterHookName } from "../plugins/types.js";
import type { WorkspaceRuntime } from "../workspace/runtime.js";
import { nowIso, parseJson, ulid } from "../util.js";

/** Plugin → write → hook → plugin chains stop here. */
export const MAX_HOOK_DEPTH = 5;
const MAX_ATTEMPTS = 6;
const RETENTION_MS = 7 * 86_400_000;
const HEAD_OF_LINE = `NOT EXISTS (SELECT 1 FROM _crm_deliveries e WHERE e.plugin_id = d.plugin_id AND e.status = 'pending' AND e.event_id < d.event_id)`;

export interface DeliveryRow {
	eventId: string;
	event: string;
	pluginId: string;
	status: "pending" | "done" | "failed";
	attempts: number;
	nextAttemptAt: string;
	lastError: string | null;
	createdAt: string;
	updatedAt: string;
}

/**
 * The transactional outbox. "After" events are written in the same SQLite
 * transaction as the change that caused them, one delivery per subscribed
 * plugin, then delivered by the Durable Object's alarm with exponential
 * backoff. A crash between commit and delivery loses nothing.
 */
export class Outbox {
	constructor(private readonly rt: WorkspaceRuntime) {}

	/** Call inside the write's transaction. */
	enqueue(name: AfterHookName, payload: unknown, scope: InvocationScope): void {
		if (scope.depth > MAX_HOOK_DEPTH) {
			this.rt.log({ level: "warn", message: `Dropped ${name}: hook chain deeper than ${MAX_HOOK_DEPTH}` });
			return;
		}
		const exclude = scope.origin.source === "plugin" ? scope.origin.pluginId : undefined;
		const subscribers = this.rt.plugins.subscribers(name, { exclude });
		if (subscribers.length === 0) return;
		const id = ulid();
		const now = this.rt.now();
		this.rt.db.run(`INSERT INTO _crm_events (id, name, payload, depth, created_at) VALUES (?, ?, ?, ?, ?)`, [
			id,
			name,
			JSON.stringify(payload),
			scope.depth,
			nowIso(this.rt.now),
		]);
		for (const sub of subscribers) {
			this.rt.db.run(
				`INSERT INTO _crm_deliveries (event_id, plugin_id, status, attempts, next_attempt_at, updated_at) VALUES (?, ?, 'pending', 0, ?, ?)`,
				[id, sub.plugin.manifest.id, now, nowIso(this.rt.now)],
			);
		}
		this.rt.requestWake(now);
	}

	nextDue(): number | null {
		// Only each plugin's oldest pending delivery can run; the rest wait behind it.
		const row = one(
			this.rt.db,
			`SELECT MIN(d.next_attempt_at) AS t FROM _crm_deliveries d WHERE d.status = 'pending' AND ${HEAD_OF_LINE}`,
		);
		return row?.t == null ? null : Number(row.t);
	}

	/** Deliver everything due. Per plugin, events go out in order. */
	async drain(limit = 200): Promise<{ delivered: number; failed: number }> {
		const due = this.rt.db.all(
			`SELECT d.event_id, d.plugin_id, d.attempts, e.name, e.payload, e.depth
			 FROM _crm_deliveries d JOIN _crm_events e ON e.id = d.event_id
			 WHERE d.status = 'pending' AND d.next_attempt_at <= ?
			   AND NOT EXISTS (SELECT 1 FROM _crm_deliveries w WHERE w.plugin_id = d.plugin_id AND w.status = 'pending'
			                   AND w.event_id < d.event_id AND w.next_attempt_at > ?)
			 ORDER BY d.event_id LIMIT ?`,
			[this.rt.now(), this.rt.now(), limit],
		);
		const byPlugin = new Map<string, typeof due>();
		for (const row of due) {
			const list = byPlugin.get(String(row.plugin_id)) ?? [];
			list.push(row);
			byPlugin.set(String(row.plugin_id), list);
		}
		let delivered = 0;
		let failed = 0;
		await Promise.all(
			[...byPlugin.entries()].map(async ([pluginId, rows]) => {
				for (const row of rows) {
					const ok = await this.deliver(pluginId, row);
					if (ok) delivered++;
					else {
						failed++;
						// Keep this plugin's order: stop at its first failure.
						break;
					}
				}
			}),
		);
		this.prune();
		return { delivered, failed };
	}

	private async deliver(pluginId: string, row: Record<string, SqlValue>): Promise<boolean> {
		const eventId = String(row.event_id);
		const name = String(row.name) as AfterHookName;
		const plugin = this.rt.plugins.active().find((p) => p.manifest.id === pluginId);
		const hook = plugin?.manifest.hooks.find((h) => h.name === name);
		if (!plugin || !hook) {
			this.mark(eventId, pluginId, "done", Number(row.attempts), "skipped: plugin inactive or no longer subscribed");
			return true;
		}
		const payload = parseJson<{ origin?: InvocationScope["origin"] }>(row.payload, {});
		try {
			await this.rt.plugins.invoke(
				plugin,
				name,
				payload,
				{ origin: payload.origin ?? { source: "system" }, depth: Number(row.depth) },
				hook.timeout ?? 10_000,
			);
			this.mark(eventId, pluginId, "done", Number(row.attempts) + 1, null);
			return true;
		} catch (error) {
			const attempts = Number(row.attempts) + 1;
			const message = error instanceof Error ? error.message : String(error);
			this.rt.log({ level: "warn", plugin: pluginId, message: `${name} delivery failed (attempt ${attempts})`, data: message });
			if (attempts >= MAX_ATTEMPTS) this.mark(eventId, pluginId, "failed", attempts, message);
			else {
				const backoff = 30_000 * 2 ** (attempts - 1);
				this.rt.db.run(
					`UPDATE _crm_deliveries SET attempts = ?, next_attempt_at = ?, last_error = ?, updated_at = ? WHERE event_id = ? AND plugin_id = ?`,
					[attempts, this.rt.now() + backoff, message.slice(0, 1000), nowIso(this.rt.now), eventId, pluginId],
				);
			}
			return false;
		}
	}

	private mark(eventId: string, pluginId: string, status: "done" | "failed", attempts: number, error: string | null): void {
		this.rt.db.run(
			`UPDATE _crm_deliveries SET status = ?, attempts = ?, last_error = ?, updated_at = ? WHERE event_id = ? AND plugin_id = ?`,
			[status, attempts, error?.slice(0, 1000) ?? null, nowIso(this.rt.now), eventId, pluginId],
		);
	}

	/** Put a failed delivery back in the queue. */
	retry(eventId: string, pluginId: string): boolean {
		const changed = this.rt.db.run(
			`UPDATE _crm_deliveries SET status = 'pending', attempts = 0, next_attempt_at = ?, updated_at = ? WHERE event_id = ? AND plugin_id = ? AND status = 'failed'`,
			[this.rt.now(), nowIso(this.rt.now), eventId, pluginId],
		).changes;
		if (changed) this.rt.requestWake(this.rt.now());
		return changed > 0;
	}

	list(opts: { status?: string; pluginId?: string; limit?: number } = {}): DeliveryRow[] {
		const clauses: string[] = [];
		const params: SqlValue[] = [];
		if (opts.status) {
			clauses.push(`d.status = ?`);
			params.push(opts.status);
		}
		if (opts.pluginId) {
			clauses.push(`d.plugin_id = ?`);
			params.push(opts.pluginId);
		}
		return this.rt.db
			.all(
				`SELECT d.*, e.name, e.created_at AS event_created_at FROM _crm_deliveries d JOIN _crm_events e ON e.id = d.event_id
				 ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""} ORDER BY d.event_id DESC LIMIT ?`,
				[...params, Math.min(opts.limit ?? 100, 500)],
			)
			.map((r) => ({
				eventId: String(r.event_id),
				event: String(r.name),
				pluginId: String(r.plugin_id),
				status: String(r.status) as DeliveryRow["status"],
				attempts: Number(r.attempts),
				nextAttemptAt: new Date(Number(r.next_attempt_at)).toISOString(),
				lastError: r.last_error == null ? null : String(r.last_error),
				createdAt: String(r.event_created_at),
				updatedAt: String(r.updated_at),
			}));
	}

	private prune(): void {
		const cutoff = new Date(this.rt.now() - RETENTION_MS).toISOString();
		this.rt.db.run(
			`DELETE FROM _crm_events WHERE created_at < ? AND NOT EXISTS (SELECT 1 FROM _crm_deliveries d WHERE d.event_id = _crm_events.id AND d.status = 'pending')`,
			[cutoff],
		);
		this.rt.db.run(`DELETE FROM _crm_deliveries WHERE event_id NOT IN (SELECT id FROM _crm_events)`);
	}
}
