import { cn, LayerCard, SkeletonLine } from "@cloudflare/kumo";
import { ClockCounterClockwiseIcon } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { AppLink } from "../components/AppLink";
import { EmptyState, ErrorState, Page, PageHeader, Section } from "../components/Page";
import { LazyPluginBlocks as PluginBlocks } from "../components/LazyPluginBlocks";
import { api } from "../lib/api";
import { bySortOrder, href, useApp } from "../lib/app";
import { formatCount, relativeTime } from "../lib/format";
import { iconFor } from "../lib/icons";
import type { EntryRef } from "../lib/types";

export function Dashboard() {
	const app = useApp();
	const dash = useQuery({
		queryKey: ["dashboard"],
		queryFn: () => api<{ counts: Record<string, number>; recent: EntryRef[] }>("/api/dashboard"),
	});
	const collections = [...app.collections].sort((a, b) => (a.scope === "customer" ? -1 : b.scope === "customer" ? 1 : bySortOrder(a, b)));
	const bySlug = new Map(app.collections.map((c) => [c.slug, c]));
	const greetingName = app.user.name?.split(" ")[0];

	return (
		<Page>
			<PageHeader title={greetingName ? `Hello, ${greetingName}` : "Dashboard"} description={app.workspace.name || app.settings.name} />

			{dash.error && <ErrorState error={dash.error} onRetry={() => dash.refetch()} />}

			{/* One row on wide screens, however many collections there are, so the last row never has a hole. */}
			<div className="grid grid-cols-[repeat(auto-fill,minmax(9.5rem,1fr))] gap-3">
				{collections.map((c) => {
					const Icon = iconFor(c.icon);
					const count = dash.data?.counts[c.slug];
					return (
						<AppLink key={c.slug} href={href.list(c.slug)} className="group rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-kumo-brand">
							<LayerCard className="h-full p-4 transition-colors group-hover:bg-kumo-tint">
								<div className="flex items-center gap-2 text-sm text-kumo-subtle">
									<Icon className="size-4" />
									<span className="truncate">{c.label}</span>
								</div>
								<div className="tabular mt-2 text-2xl font-semibold tracking-tight text-kumo-default">
									{dash.isLoading ? <SkeletonLine className="h-7 w-16" /> : formatCount(count ?? 0)}
								</div>
							</LayerCard>
						</AppLink>
					);
				})}
			</div>

			<div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-6">
				<div className={cn(app.plugins.widgets.length ? "lg:col-span-3" : "lg:col-span-6")}>
					<Section title="Recent changes" flush>
						{dash.isLoading ? (
							<div className="flex flex-col gap-3 p-5">
								{Array.from({ length: 5 }, (_, i) => (
									<SkeletonLine key={i} />
								))}
							</div>
						) : !dash.data?.recent.length ? (
							<EmptyState icon={<ClockCounterClockwiseIcon size={28} />} title="Nothing yet" description="Entries you and your team change show up here." />
						) : (
							<ul className="divide-y divide-kumo-hairline">
								{dash.data.recent.map((r) => {
									const c = bySlug.get(r.collection);
									const Icon = iconFor(c?.icon);
									return (
										<li key={`${r.collection}/${r.id}`}>
											<AppLink
												href={href.entry(r.collection, r.id)}
												className="flex items-center gap-3 px-5 py-3 outline-none hover:bg-kumo-tint focus-visible:bg-kumo-tint"
											>
												<Icon className="size-4 shrink-0 text-kumo-subtle" />
												<span className="min-w-0 flex-1 truncate text-sm text-kumo-default">{r.title}</span>
												<span className="hidden text-xs text-kumo-subtle sm:inline">{c?.labelSingular ?? r.collection}</span>
												<span className="w-24 shrink-0 text-right text-xs text-kumo-subtle" title={r.updatedAt}>
													{relativeTime(r.updatedAt)}
												</span>
											</AppLink>
										</li>
									);
								})}
							</ul>
						)}
					</Section>
				</div>
				{app.plugins.widgets.map((w) => (
					<div
						key={`${w.pluginId}/${w.id}`}
						className={cn(w.size === "full" && "lg:col-span-6", w.size === "half" && "lg:col-span-3", w.size === "third" && "lg:col-span-2")}
					>
						<Section title={w.title}>
							<PluginBlocks pluginId={w.pluginId} page={`widget:${w.id}`} compact />
						</Section>
					</div>
				))}
			</div>
		</Page>
	);
}
