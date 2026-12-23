import type { HookName, SandboxRoutePayload, SandboxRunner, SandboxedPluginRef } from "@the-crm/core";
import type { SandboxMeta } from "@the-crm/core/bridge-client";
import { WRAPPER_SOURCE } from "./wrapper.js";

export interface WorkerLoaderLimits {
	cpuMs?: number;
	subRequests?: number;
}

interface PluginEntrypoint {
	hook(name: string, event: unknown, invocationId: string, meta: SandboxMeta): Promise<unknown>;
	route(name: string, payload: SandboxRoutePayload, invocationId: string, meta: SandboxMeta): Promise<unknown>;
}

interface WorkerLoader {
	get(
		name: string,
		config: () => {
			compatibilityDate: string;
			mainModule: string;
			modules: Record<string, string | { js: string }>;
			env?: Record<string, unknown>;
			globalOutbound?: null;
			limits?: WorkerLoaderLimits;
		},
	): { getEntrypoint<T>(name?: string): T };
}

export interface BridgeProps {
	pluginId: string;
}

/**
 * Runs each sandboxed plugin in its own Worker Loader isolate:
 * `globalOutbound: null` so it has no network, and a single BRIDGE binding
 * whose props (which plugin) are set here, by the host. The isolate is
 * keyed by plugin + code hash, so a new upload gets a fresh one.
 */
export class WorkerLoaderSandbox implements SandboxRunner {
	constructor(
		private readonly loader: WorkerLoader,
		private readonly makeBridge: (props: BridgeProps) => unknown,
		private readonly limits: WorkerLoaderLimits = { cpuMs: 50, subRequests: 50 },
	) {}

	private entrypoint(plugin: SandboxedPluginRef): PluginEntrypoint {
		const name = `${plugin.manifest.id}:${plugin.codeHash.slice(0, 16)}`;
		const stub = this.loader.get(name, () => ({
			compatibilityDate: "2026-04-01",
			mainModule: "wrapper.js",
			modules: { "wrapper.js": { js: WRAPPER_SOURCE }, "plugin.js": { js: plugin.code } },
			env: { BRIDGE: this.makeBridge({ pluginId: plugin.manifest.id }) },
			globalOutbound: null,
			limits: this.limits,
		}));
		return stub.getEntrypoint<PluginEntrypoint>();
	}

	invokeHook(plugin: SandboxedPluginRef, hook: HookName, event: unknown, invocationId: string, meta: SandboxMeta): Promise<unknown> {
		return this.entrypoint(plugin).hook(hook, event, invocationId, meta);
	}

	invokeRoute(plugin: SandboxedPluginRef, route: string, payload: SandboxRoutePayload, invocationId: string, meta: SandboxMeta): Promise<unknown> {
		return this.entrypoint(plugin).route(route, payload, invocationId, meta);
	}

	static fromEnv(env: { LOADER?: unknown }, makeBridge: (props: BridgeProps) => unknown, limits?: WorkerLoaderLimits): WorkerLoaderSandbox | null {
		return env.LOADER ? new WorkerLoaderSandbox(env.LOADER as WorkerLoader, makeBridge, limits) : null;
	}
}
