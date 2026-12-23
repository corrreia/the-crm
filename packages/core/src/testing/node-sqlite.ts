import { DatabaseSync } from "node:sqlite";
import type { CodeRunner } from "../api/codemode.js";
import type { SqlDriver, SqlValue } from "../db/driver.js";
import type { AuthDatabase, AuthStatement } from "../sign-in/database.js";
import { BRIDGE_CLIENT_SOURCE } from "../plugins/bridge-client.js";
import type { SandboxRunner } from "../plugins/sandbox.js";
import type { PluginManager } from "../plugins/manager.js";
import { CustomerRuntime } from "../customer/runtime.js";
import type { CustomerClient } from "../workspace/runtime.js";
import type { FileStore } from "../files/files.js";

/** A SqlDriver over node:sqlite, for tests and local tooling. */
export function nodeSqliteDriver(path = ":memory:"): SqlDriver & { close(): void } {
	const db = new DatabaseSync(path);
	db.exec("PRAGMA foreign_keys = ON");
	let depth = 0;
	return {
		all(sql, params = []) {
			return db.prepare(sql).all(...(params as SqlValue[] as never[])) as never;
		},
		run(sql, params = []) {
			const result = db.prepare(sql).run(...(params as SqlValue[] as never[]));
			return { changes: Number(result.changes) };
		},
		transaction(fn) {
			if (depth > 0) return fn();
			depth++;
			db.exec("BEGIN");
			try {
				const result = fn();
				db.exec("COMMIT");
				return result;
			} catch (error) {
				db.exec("ROLLBACK");
				throw error;
			} finally {
				depth--;
			}
		},
		sizeBytes() {
			const page = db.prepare("PRAGMA page_size").get() as { page_size: number };
			const count = db.prepare("PRAGMA page_count").get() as { page_count: number };
			return page.page_size * count.page_count;
		},
		close() {
			db.close();
		},
	};
}

/** As much of a D1 database over node:sqlite as signing in uses. */
export function nodeD1(): AuthDatabase & { sqlite: DatabaseSync } {
	const db = new DatabaseSync(":memory:");
	const statement = (sql: string, values: unknown[] = []): AuthStatement => ({
		bind: (...next) => statement(sql, next),
		async all() {
			const results = db.prepare(sql).all(...(values as never[]));
			const meta = db.prepare(`SELECT changes() AS changes, last_insert_rowid() AS last_row_id`).get();
			return { results, meta } as never;
		},
		async run() {
			return this.all();
		},
	});
	return {
		sqlite: db,
		prepare: (sql) => statement(sql),
		async batch(statements) {
			db.exec("BEGIN");
			try {
				const results = [];
				for (const s of statements) results.push(await s.all());
				db.exec("COMMIT");
				return results;
			} catch (error) {
				db.exec("ROLLBACK");
				throw error;
			}
		},
		async exec(sql) {
			db.exec(sql);
		},
	};
}

/** Files in memory, refusing a body of another length as R2 does. */
export function localFiles(): FileStore & { bytes: Map<string, Uint8Array> } {
	const bytes = new Map<string, Uint8Array>();
	return {
		bytes,
		async put(id, body, size) {
			const content = new Uint8Array(await new Response(body as BodyInit).arrayBuffer());
			if (content.length !== size) throw new TypeError("The body is not as long as it said");
			bytes.set(id, content);
		},
		async get(id) {
			const content = bytes.get(id);
			return content ? (new Response(content.slice()).body as ReadableStream<Uint8Array>) : null;
		},
		async delete(ids) {
			for (const id of ids) bytes.delete(id);
		},
	};
}

/**
 * Runs sandboxed bundles in-process through the real bridge client and
 * the host's bridgeCall, with arguments and results structured-cloned as
 * an RPC boundary would. Not isolation: for tests only.
 */
export function localSandboxRunner(getManager: () => PluginManager): SandboxRunner {
	const modules = new Map<string, Promise<{ default?: unknown }>>();
	const factory = new Function(`${BRIDGE_CLIENT_SOURCE}; return { runHook, runRoute };`) as () => {
		runHook: (plugin: unknown, name: string, event: unknown, call: unknown, meta: unknown) => Promise<unknown>;
		runRoute: (plugin: unknown, name: string, payload: unknown, call: unknown, meta: unknown) => Promise<unknown>;
	};
	const { runHook, runRoute } = factory();
	const load = (code: string, hash: string) => {
		let mod = modules.get(hash);
		if (!mod) {
			mod = import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
			modules.set(hash, mod);
		}
		return mod;
	};
	const caller = (pluginId: string, invocationId: string) => async (path: string, args: unknown[]) =>
		structuredClone(
			await getManager()
				.bridgeCall(pluginId, invocationId, path, structuredClone(args))
				// As Workers RPC does: whatever else the error carried is lost.
				.catch((error: unknown) => Promise.reject(new Error(error instanceof Error ? error.message : String(error)))),
		);
	return {
		async invokeHook(plugin, hook, event, invocationId, meta) {
			const mod = await load(plugin.code, plugin.codeHash);
			return structuredClone(await runHook(mod.default, hook, structuredClone(event), caller(plugin.manifest.id, invocationId), meta));
		},
		async invokeRoute(plugin, route, payload, invocationId, meta) {
			const mod = await load(plugin.code, plugin.codeHash);
			return structuredClone(await runRoute(mod.default, route, structuredClone(payload), caller(plugin.manifest.id, invocationId), meta));
		},
	};
}

/** Runs assistants' code in-process, with JSON across the boundary as in the real sandbox. Not isolation: for tests only. */
export function localCodeRunner(): CodeRunner {
	const copy = (value: unknown) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
	return {
		async run(code, namespaces) {
			const logs: string[] = [];
			const names = Object.keys(namespaces);
			const proxies = names.map(
				(name) =>
					new Proxy(
						{},
						{
							get: (_, fn) => async (...args: unknown[]) => {
								const target = namespaces[name]![String(fn)];
								if (!target) throw new Error(`Tool "${String(fn)}" not found`);
								return copy(await target(...copy(args)));
							},
						},
					),
			);
			try {
				const run = new Function(...names, "console", `return (async () => {${code}\n})()`);
				return { result: copy(await run(...proxies, { log: (...a: unknown[]) => logs.push(a.map(String).join(" ")) })), logs };
			} catch (error) {
				return { error: error instanceof Error ? error.message : String(error), logs };
			}
		},
	};
}

/**
 * Customers' objects for tests: one in-memory database per customer, with
 * requests and responses structured-cloned as Durable Object RPC would.
 */
export function localCustomers(): {
	client: (customerId: string) => CustomerClient;
	runtime: (customerId: string) => CustomerRuntime;
	ids: () => string[];
} {
	const runtimes = new Map<string, CustomerRuntime>();
	const runtime = (customerId: string) => {
		let rt = runtimes.get(customerId);
		if (!rt) {
			rt = new CustomerRuntime(nodeSqliteDriver());
			runtimes.set(customerId, rt);
		}
		return rt;
	};
	return {
		client: (customerId) => ({
			async exec(request) {
				return structuredClone(runtime(customerId).exec(structuredClone(request)));
			},
		}),
		runtime,
		ids: () => [...runtimes.keys()],
	};
}
