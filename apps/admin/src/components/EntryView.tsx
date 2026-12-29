import { Button, cn, LayerCard, SkeletonLine } from "@cloudflare/kumo";
import { CheckCircleIcon, InfoIcon, WarningCircleIcon, WarningIcon } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../lib/api";
import { href, listFields, useApp } from "../lib/app";
import { formatCount, formatDateTime, formatDay, formatMonth, todayIn } from "../lib/format";
import { iconFor } from "../lib/icons";
import type { Collection, Entry, EntryAlert, Field, Settings, TimelineData, TimelineItem } from "../lib/types";
import { AppLink } from "./AppLink";
import { ErrorState } from "./Page";
import { ValueView } from "./ValueView";

const WIDE: Field["type"][] = ["longText", "json", "multiSelect", "file"];

/** The fields that matter most, large, in one strip. */
export function Highlights({ fields, entry }: { fields: Field[]; entry: Entry }) {
	const app = useApp();
	if (!fields.length) return null;
	return (
		<LayerCard className="grid grid-cols-2 gap-px overflow-hidden bg-kumo-hairline p-0 sm:grid-cols-[repeat(auto-fit,minmax(10rem,1fr))]">
			{fields.map((f) => (
				<div key={f.slug} className="min-w-0 bg-kumo-base px-5 py-3.5">
					<div className="truncate text-xs text-kumo-subtle">{f.label}</div>
					<div className="mt-1 truncate text-lg font-medium text-kumo-default">
						<ValueView field={f} value={entry.data[f.slug]} settings={app.settings} entry={entry} />
					</div>
				</div>
			))}
		</LayerCard>
	);
}

/** Every value of an entry, read-only: label above value, as in the form but without the controls. */
export function DetailsList({ fields, entry, columns = 2 }: { fields: Field[]; entry: Entry; columns?: 1 | 2 }) {
	const app = useApp();
	if (!fields.length) return <p className="text-sm text-kumo-subtle">Nothing else to show.</p>;
	return (
		<dl className={cn("grid grid-cols-1 gap-x-6 gap-y-4", columns === 2 && "md:grid-cols-2")}>
			{fields.map((f) => (
				<div key={f.slug} className={cn("min-w-0", columns === 2 && WIDE.includes(f.type) && "md:col-span-2")}>
					<dt className="text-xs text-kumo-subtle">{f.label}</dt>
					<dd className={cn("mt-1 text-sm text-kumo-default", f.type === "longText" ? "whitespace-pre-wrap" : "break-words")}>
						<ValueView field={f} value={entry.data[f.slug]} settings={app.settings} entry={entry} />
					</dd>
				</div>
			))}
		</dl>
	);
}

const TONE = {
	danger: { icon: WarningCircleIcon, box: "bg-kumo-danger-tint", fg: "text-kumo-danger" },
	warning: { icon: WarningIcon, box: "bg-kumo-warning-tint", fg: "text-kumo-warning" },
	info: { icon: InfoIcon, box: "bg-kumo-info-tint", fg: "text-kumo-info" },
	success: { icon: CheckCircleIcon, box: "bg-kumo-success-tint", fg: "text-kumo-success" },
} as const;

/** What plugins say an agent should know first. Renders nothing while loading or when all is well. */
export function AlertStrip({ collection, id }: { collection: string; id: string }) {
	const app = useApp();
	const wanted = app.plugins.alerts.some((a) => a.collections.includes(collection));
	const alerts = useQuery({
		queryKey: ["alerts", collection, id],
		queryFn: () => api<{ alerts: EntryAlert[] }>(`/api/entries/${collection}/${encodeURIComponent(id)}/alerts`),
		enabled: wanted,
	});
	const items = alerts.data?.alerts ?? [];
	if (!items.length) return null;
	return (
		<ul className="grid grid-cols-1 gap-2 md:grid-cols-2" aria-label="Alerts">
			{items.map((a, i) => {
				const tone = TONE[a.tone];
				const Icon = tone.icon;
				return (
					<li key={`${a.pluginId}-${i}`} className={cn("flex min-w-0 items-start gap-3 rounded-lg px-4 py-3", tone.box)}>
						<Icon className={cn("mt-0.5 size-5 shrink-0", tone.fg)} weight="fill" aria-hidden="true" />
						<div className="min-w-0">
							<p className={cn("text-sm font-medium", tone.fg)}>{a.title}</p>
							{a.description && <p className="mt-0.5 text-sm text-kumo-strong">{a.description}</p>}
						</div>
					</li>
				);
			})}
		</ul>
	);
}

function monthOf(at: string, settings: Settings): string {
	const d = new Date(at.length === 10 ? `${at}T12:00:00Z` : at);
	return Number.isNaN(d.getTime()) ? at.slice(0, 7) : formatMonth(d, at.length === 10 ? { ...settings, timezone: "UTC" } : settings);
}

type Row = Omit<TimelineItem, "at" | "field"> & { at: string | null; field: string | null };

/** One entry on the timeline of the entry `pageId`, which its own row need not name. */
function TimelineRow({ item, collection, pageId }: { item: Row; collection: Collection | undefined; pageId: string }) {
	const app = useApp();
	const Icon = iconFor(collection?.icon);
	const fields = collection ? listFields(collection).filter((f) => f.slug !== collection.titleField && f.slug !== item.field && f.type !== "longText" && !(f.type === "reference" && item.entry.data[f.slug] === pageId)).slice(0, 4) : [];
	const dateField = collection?.fields.find((f) => f.slug === item.field);
	const when = !item.at ? "No date" : dateField?.type === "date" ? formatDay(item.at, app.settings) : formatDateTime(item.at, app.settings);
	return (
		<li className="relative flex gap-4 pb-5 last:pb-0">
			<span className="relative z-10 inline-flex size-8 shrink-0 items-center justify-center rounded-full bg-kumo-base text-kumo-strong ring-1 ring-kumo-line">
				<Icon className="size-4" />
			</span>
			<div className="min-w-0 flex-1 pt-1">
				<div className="flex flex-wrap items-baseline justify-between gap-x-3">
					<AppLink href={href.entry(item.entry.collection, item.entry.id)} className="min-w-0 truncate text-sm font-medium text-kumo-default hover:underline">
						{item.entry.title}
					</AppLink>
					<time className="shrink-0 text-xs text-kumo-subtle" dateTime={item.at ?? undefined} title={dateField?.label}>
						{when}
					</time>
				</div>
				<div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-kumo-subtle">
					<span>{collection?.labelSingular ?? item.entry.collection}</span>
					{fields.map((f) =>
						item.entry.data[f.slug] == null || item.entry.data[f.slug] === "" ? null : (
							<span key={f.slug} className="inline-flex items-center gap-1">
								<ValueView field={f} value={item.entry.data[f.slug]} settings={app.settings} entry={item.entry} />
							</span>
						),
					)}
				</div>
			</div>
		</li>
	);
}

/** What leads to an entry: what has no date yet, what is to come, then the past by month, newest first. */
export function Timeline({ collection, id }: { collection: string; id: string }) {
	const app = useApp();
	const [limit, setLimit] = useState(25);
	const timeline = useQuery({
		queryKey: ["timeline", collection, id, limit],
		queryFn: () => api<TimelineData>(`/api/entries/${collection}/${encodeURIComponent(id)}/timeline`, { query: { limit } }),
		placeholderData: (prev) => prev,
	});
	if (timeline.error) return <ErrorState error={timeline.error} onRetry={() => timeline.refetch()} />;
	if (!timeline.data) {
		return (
			<div className="flex flex-col gap-4">
				{Array.from({ length: 5 }, (_, i) => (
					<SkeletonLine key={i} />
				))}
			</div>
		);
	}
	const { items, more, undated } = timeline.data;
	if (!items.length && !undated.total) return <p className="text-sm text-kumo-subtle">Nothing has happened yet.</p>;
	const byCollection = new Map(app.collections.map((c) => [c.slug, c]));
	const today = todayIn(app.settings);
	const months: Array<{ month: string; items: Row[] }> = [];
	if (undated.total) months.push({ month: `No date · ${formatCount(undated.total)}`, items: undated.items.map((entry) => ({ at: null, field: null, entry })) });
	for (const item of items) {
		const month = item.at.slice(0, 10) > today ? "Upcoming" : monthOf(item.at, app.settings);
		const last = months[months.length - 1];
		if (last?.month === month) last.items.push(item);
		else months.push({ month, items: [item] });
	}
	return (
		<div className="flex flex-col gap-6">
			{months.map(({ month, items }) => (
				<section key={month}>
					<h3 className="mb-3 text-xs font-medium uppercase tracking-wide text-kumo-subtle">{month}</h3>
					<ol className="relative before:absolute before:bottom-2 before:left-4 before:top-2 before:w-px before:bg-kumo-line">
						{items.map((item) => (
							<TimelineRow key={`${item.entry.collection}/${item.entry.id}`} item={item} collection={byCollection.get(item.entry.collection)} pageId={id} />
						))}
					</ol>
				</section>
			))}
			{more && limit < 100 && (
				<div>
					<Button variant="secondary" size="sm" loading={timeline.isFetching} onClick={() => setLimit((l) => Math.min(100, l + 25))}>
						Show more
					</Button>
				</div>
			)}
			{more && limit >= 100 && <p className="text-xs text-kumo-subtle">Showing the latest 100.</p>}
		</div>
	);
}
