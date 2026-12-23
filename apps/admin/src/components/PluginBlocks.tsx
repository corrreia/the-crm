import { BlockRenderer, type Block, type BlockInteraction, type BlockResponse, type LinkTarget } from "@the-crm/blocks";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { useCallback } from "react";
import { useApp } from "../lib/app";
import { adminRoute, linkTarget, type EntryRef } from "../lib/plugins";
import { ErrorState, SkeletonRows } from "./Page";
import { useToast } from "./toast";

/**
 * A plugin page, widget or entry panel, drawn from the Block Kit blocks its
 * `admin` route returns. A panel names itself and the entry on every call;
 * the server loads the entry and checks the panel is declared for it.
 */
export function PluginBlocks({ pluginId, page, panel, compact }: { pluginId: string; page?: string; panel?: { id: string; entry: EntryRef }; compact?: boolean }) {
	const queryClient = useQueryClient();
	const app = useApp();
	const router = useRouter();
	const toast = useToast();
	const key = panel ? ["plugin-panel", pluginId, panel.id, panel.entry.collection, panel.entry.id] : ["plugin-blocks", pluginId, page];
	const where: Record<string, unknown> = panel ? { panel: panel.id, entry: panel.entry } : { page };

	const load = useQuery({
		queryKey: key,
		queryFn: () => adminRoute(pluginId, { type: panel ? "panel_load" : "page_load", ...where }),
		staleTime: 30_000,
	});

	const resolveLinkTarget = useCallback((target: LinkTarget) => linkTarget(pluginId, target), [pluginId]);

	const act = useMutation({
		mutationFn: (interaction: BlockInteraction) => adminRoute(pluginId, { ...interaction, ...where }),
		onSuccess: (res) => {
			if (res.toast) {
				if (res.toast.type === "error") toast.error(new Error(res.toast.message), "Plugin");
				else if (res.toast.type === "success") toast.success(res.toast.message);
				else toast.info(res.toast.message);
			}
			if (res.refresh) {
				void queryClient.invalidateQueries({ queryKey: key });
				// A panel's button may have changed the entry it sits on.
				if (panel) void queryClient.invalidateQueries({ queryKey: ["entry", panel.entry.collection, panel.entry.id] });
			}
			else if (Array.isArray(res.blocks) && res.blocks.length) queryClient.setQueryData(key, res);
			if (res.navigate) {
				const to = resolveLinkTarget(res.navigate);
				if (to?.startsWith("/")) void router.navigate({ href: to });
				else if (to) window.open(to, "_blank", "noopener");
			}
		},
		onError: (err) => toast.error(err),
	});

	if (load.isLoading) return <SkeletonRows rows={compact ? 3 : 6} className="p-0" />;
	if (load.error) return <ErrorState error={load.error} onRetry={() => load.refetch()} />;
	const blocks: Block[] = load.data?.blocks ?? [];
	return <BlockRenderer blocks={blocks} onAction={(i) => act.mutate(i)} resolveLinkTarget={resolveLinkTarget} locale={app.settings.locale} />;
}
