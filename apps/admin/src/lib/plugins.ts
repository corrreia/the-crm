import type { BlockResponse, LinkTarget } from "@the-crm/blocks";
import { api } from "./api";
import { href } from "./app";

// Kept apart from components/PluginBlocks, which loads Block Kit and its charts.

export function adminRoute(pluginId: string, body: Record<string, unknown>) {
	return api<BlockResponse>(`/api/plugins/${encodeURIComponent(pluginId)}/routes/admin`, { method: "POST", body });
}

export interface EntryRef {
	collection: string;
	id: string;
}

/** A plugin's link target, as a path in the app or an external URL. */
export function linkTarget(pluginId: string, target: LinkTarget): string | null {
	switch (target.kind) {
		case "content":
			return href.entry(target.collection, target.id);
		case "plugin-page":
			return href.pluginPage(pluginId, target.path);
		case "plugin-settings":
			return `/settings/plugins/${encodeURIComponent(pluginId)}`;
		case "external":
			return /^https?:\/\//i.test(target.url) ? target.url : null;
	}
}
