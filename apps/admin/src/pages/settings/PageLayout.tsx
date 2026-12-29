import { Badge, Banner, Button, Select } from "@cloudflare/kumo";
import { ArrowDownIcon, ArrowUpIcon, WarningIcon, XIcon } from "@phosphor-icons/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Section } from "../../components/Page";
import { useToast } from "../../components/toast";
import { api } from "../../lib/api";
import { sortedFields, useApp } from "../../lib/app";
import { customerTabs, HIDDEN, highlightFields, OVERVIEW, panelKey, placedPanels } from "../../lib/layout";
import { AppLink } from "../../components/AppLink";
import type { Collection, CollectionLayout } from "../../lib/types";
import { TimelineSettings } from "./TimelineSettings";

const MAX_HIGHLIGHTS = 6;
const OFF = "__off__";

function move<T>(list: T[], index: number, delta: number): T[] {
	const next = [...list];
	const [item] = next.splice(index, 1);
	next.splice(index + delta, 0, item!);
	return next;
}

function Row({ children, index, count, onMove, label }: { children: React.ReactNode; index: number; count: number; onMove: (d: number) => void; label: string }) {
	return (
		<li className="flex items-center gap-3 px-4 py-2.5">
			<div className="flex min-w-0 flex-1 items-center gap-3">{children}</div>
			<div className="flex shrink-0 gap-0.5">
				<Button size="sm" variant="ghost" shape="square" icon={ArrowUpIcon} aria-label={`Move ${label} up`} disabled={index === 0} onClick={() => onMove(-1)} />
				<Button size="sm" variant="ghost" shape="square" icon={ArrowDownIcon} aria-label={`Move ${label} down`} disabled={index === count - 1} onClick={() => onMove(1)} />
			</div>
		</li>
	);
}

/** How an entry's page shows this collection: highlighted fields, plugin panels, its timeline, and its place on the customer's. */
export function PageLayoutSettings({ collection }: { collection: Collection }) {
	const app = useApp();
	const toast = useToast();
	const queryClient = useQueryClient();
	const fields = sortedFields(collection);
	const isCustomer = collection.scope === "customer";
	const tabs = isCustomer ? customerTabs(app) : [];
	const dateFields = fields.filter((f) => f.type === "date" || f.type === "datetime");
	const customers = app.collections.find((c) => c.scope === "customer");

	const initial = () => ({
		highlights: collection.layout.highlights,
		panels: placedPanels(app, collection).map((p) => ({ key: panelKey(p), place: p.place, title: p.title, pluginId: p.pluginId })),
		timelineField: collection.layout.timelineField,
		timeline: collection.layout.timeline ?? null,
	});
	const [form, setForm] = useState(initial);
	useEffect(() => setForm(initial()), [collection, app.plugins.panels]); // eslint-disable-line react-hooks/exhaustive-deps

	const save = useMutation({
		mutationFn: () => {
			const layout: Partial<CollectionLayout> = {
				highlights: form.highlights,
				panels: form.panels.map(({ key, place }) => ({ key, place })),
				...(collection.scope === "child" && { timelineField: form.timelineField }),
				// Only an edit is sent, so what the API stored stays as it was.
				// Elsewhere an empty timeline is no timeline; for customers it is one that shows nothing.
				...(form.timeline !== (collection.layout.timeline ?? null) && { timeline: !isCustomer && !form.timeline?.length ? null : form.timeline }),
			};
			return api<Collection>(`/api/schema/collections/${collection.slug}`, { method: "PATCH", body: { layout } });
		},
		onSuccess: () => {
			void queryClient.invalidateQueries({ queryKey: ["app"] });
			void queryClient.invalidateQueries({ queryKey: ["timeline"] });
			toast.success("Page layout saved");
		},
	});

	const bySlug = new Map(fields.map((f) => [f.slug, f]));
	const fallback = highlightFields({ ...collection, layout: { ...collection.layout, highlights: [] } });
	const addable = fields.filter((f) => !form.highlights.includes(f.slug) && f.slug !== collection.titleField && f.type !== "json");
	const placeItems = isCustomer
		? [...tabs.map((t) => ({ value: t.id, label: t.id === OVERVIEW ? "Overview" : `${t.label} tab` })), { value: HIDDEN, label: "Hidden" }]
		: [
				{ value: OVERVIEW, label: "Shown" },
				{ value: HIDDEN, label: "Hidden" },
			];

	return (
		<Section
			title="Page layout"
			description={`How each ${collection.labelSingular.toLowerCase()}'s page reads. Editing always shows every field.`}
			actions={
				<Button size="sm" variant="primary" loading={save.isPending} onClick={() => save.mutate()}>
					Save
				</Button>
			}
		>
			<div className="flex flex-col gap-6">
				{save.error && <Banner variant="error" icon={<WarningIcon />} description={save.error.message} />}

				<div className="flex flex-col gap-2">
					<div>
						<h3 className="text-sm font-medium text-kumo-default">Highlighted fields</h3>
						<p className="text-sm text-kumo-subtle">
							Shown large at the top of the page, up to {MAX_HIGHLIGHTS}.
							{!form.highlights.length && fallback.length > 0 && ` None chosen: the page shows ${fallback.map((f) => f.label).join(", ")}.`}
						</p>
					</div>
					{form.highlights.length > 0 && (
						<ul className="divide-y divide-kumo-hairline rounded-lg ring-1 ring-kumo-hairline">
							{form.highlights.map((slug, i) => (
								<Row key={slug} index={i} count={form.highlights.length} label={bySlug.get(slug)?.label ?? slug} onMove={(d) => setForm({ ...form, highlights: move(form.highlights, i, d) })}>
									<span className="min-w-0 flex-1 truncate text-sm text-kumo-default">{bySlug.get(slug)?.label ?? slug}</span>
									<Button
										size="sm"
										variant="ghost"
										shape="square"
										icon={XIcon}
										aria-label={`Remove ${bySlug.get(slug)?.label ?? slug}`}
										onClick={() => setForm({ ...form, highlights: form.highlights.filter((s) => s !== slug) })}
									/>
								</Row>
							))}
						</ul>
					)}
					{form.highlights.length < MAX_HIGHLIGHTS && addable.length > 0 && (
						<div className="max-w-xs">
							<Select
								aria-label="Add a highlighted field"
								className="w-full"
								placeholder="Add a field…"
								value={null}
								onValueChange={(v) => v && setForm({ ...form, highlights: [...form.highlights, String(v)] })}
								items={addable.map((f) => ({ value: f.slug, label: f.label }))}
							/>
						</div>
					)}
				</div>

				{form.panels.length > 0 && (
					<div className="flex flex-col gap-2">
						<div>
							<h3 className="text-sm font-medium text-kumo-default">Plugin panels</h3>
							<p className="text-sm text-kumo-subtle">{isCustomer ? "Where each panel goes on the customer's page, in this order." : "Which panels show, in this order."}</p>
						</div>
						<ul className="divide-y divide-kumo-hairline rounded-lg ring-1 ring-kumo-hairline">
							{form.panels.map((p, i) => (
								<Row key={p.key} index={i} count={form.panels.length} label={p.title} onMove={(d) => setForm({ ...form, panels: move(form.panels, i, d) })}>
									<div className="min-w-0 flex-1">
										<div className="truncate text-sm text-kumo-default">{p.title}</div>
										<div className="truncate text-xs text-kumo-subtle">{p.pluginId}</div>
									</div>
									<div className="w-44 shrink-0">
										<Select
											aria-label={`Where ${p.title} goes`}
											className="w-full"
											value={p.place}
											onValueChange={(v) => v && setForm({ ...form, panels: form.panels.map((x) => (x.key === p.key ? { ...x, place: String(v) } : x)) })}
											items={placeItems}
										/>
									</div>
								</Row>
							))}
						</ul>
					</div>
				)}

				<TimelineSettings collection={collection} value={form.timeline} onChange={(timeline) => setForm({ ...form, timeline })} />

				{collection.scope === "child" && (
					<div className="flex max-w-md flex-col gap-2">
						<div>
							<h3 className="text-sm font-medium text-kumo-default">On the customer's timeline</h3>
							<p className="text-sm text-kumo-subtle">The date that places each {collection.labelSingular.toLowerCase()} on its customer's timeline.</p>
						</div>
						{customers?.layout.timeline ? (
							<p className="text-sm text-kumo-subtle">
								Chosen in{" "}
								<AppLink href={`/settings/collections/${customers.slug}`} className="text-kumo-link hover:underline">
									{customers.label}
								</AppLink>
								, with everything else on that timeline.
							</p>
						) : dateFields.length ? (
							<Select
								aria-label="Timeline date"
								className="w-full"
								value={form.timelineField ?? OFF}
								onValueChange={(v) => setForm({ ...form, timelineField: !v || v === OFF ? null : String(v) })}
								items={[...dateFields.map((f) => ({ value: f.slug, label: f.label })), { value: OFF, label: "Not on the timeline" }]}
							/>
						) : (
							<p className="text-sm text-kumo-subtle">
								<Badge variant="secondary">Not on the timeline</Badge> Add a date field to place it there.
							</p>
						)}
					</div>
				)}
			</div>
		</Section>
	);
}
