import { lazy, Suspense } from "react";
import type { EntryRef } from "../lib/plugins";
import { SkeletonRows } from "./Page";

// Block Kit pulls in the chart library; load it only when a plugin draws something.
const PluginBlocks = lazy(() => import("./PluginBlocks").then((m) => ({ default: m.PluginBlocks })));

export function LazyPluginBlocks(props: { pluginId: string; page?: string; panel?: { id: string; entry: EntryRef }; compact?: boolean }) {
	return (
		<Suspense fallback={<SkeletonRows rows={props.compact ? 3 : 6} className="p-0" />}>
			<PluginBlocks {...props} />
		</Suspense>
	);
}
