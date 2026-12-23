import { BRIDGE_CLIENT_SOURCE } from "@the-crm/core/bridge-client";

/**
 * Main module of every sandboxed plugin isolate. The plugin's own bundle
 * is a sibling module, `plugin.js`; this module is the same for all
 * plugins and is the only thing the host calls.
 */
export const WRAPPER_SOURCE = `
import { WorkerEntrypoint } from "cloudflare:workers";
import plugin from "plugin.js";

${BRIDGE_CLIENT_SOURCE}

export default class PluginEntrypoint extends WorkerEntrypoint {
	hook(name, event, invocationId, meta) {
		return runHook(plugin, name, event, (path, args) => this.env.BRIDGE.call(invocationId, path, args), meta);
	}
	route(name, payload, invocationId, meta) {
		return runRoute(plugin, name, payload, (path, args) => this.env.BRIDGE.call(invocationId, path, args), meta);
	}
}
`;
