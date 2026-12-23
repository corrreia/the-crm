import { useParams } from "@tanstack/react-router";
import { Page, PageHeader } from "../components/Page";
import { LazyPluginBlocks as PluginBlocks } from "../components/LazyPluginBlocks";
import { useApp } from "../lib/app";
import { iconFor } from "../lib/icons";
import { NotFound } from "./NotFound";

export function PluginPage() {
	const app = useApp();
	const params = useParams({ strict: false }) as { pluginId?: string; _splat?: string };
	const path = `/${params._splat ?? ""}`.replace(/\/+$/, "") || "/";
	const page = app.plugins.pages.find((p) => p.pluginId === params.pluginId && (p.path.startsWith("/") ? p.path : `/${p.path}`) === path);
	if (!params.pluginId || !page) return <NotFound />;
	const Icon = iconFor(page.icon);
	return (
		<Page>
			<PageHeader icon={<Icon className="size-5" />} title={page.label} />
			<PluginBlocks key={`${page.pluginId}${page.path}`} pluginId={page.pluginId} page={page.path} />
		</Page>
	);
}
