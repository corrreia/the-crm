import { Badge, Button, Select, Switch } from "@cloudflare/kumo";
import { useApp } from "../../lib/app";
import { defaultSources, timelineCandidates } from "../../lib/timeline";
import type { Collection, TimelineSource } from "../../lib/types";

const NONE = "__none__";

/** Which linked collections the timeline on this collection's pages shows, how they lead here, and by which date. */
export function TimelineSettings({ collection, value, onChange }: { collection: Collection; value: TimelineSource[] | null; onChange: (value: TimelineSource[] | null) => void }) {
	const app = useApp();
	const candidates = timelineCandidates(app.collections, collection);
	const sources = value ?? defaultSources(app.collections, collection);
	const isCustomer = collection.scope === "customer";
	const one = collection.labelSingular.toLowerCase();

	const set = (slug: string, next: TimelineSource | null) => {
		const rest = sources.filter((s) => s.collection !== slug);
		onChange(next ? candidates.flatMap((c) => (c.collection.slug === slug ? [next] : rest.filter((s) => s.collection === c.collection.slug))) : rest);
	};

	return (
		<div className="flex flex-col gap-2">
			<div className="flex flex-wrap items-start justify-between gap-2">
				<div className="min-w-0 flex-1">
					<h3 className="text-sm font-medium text-kumo-default">Timeline</h3>
					<p className="text-sm text-kumo-subtle">
						What the timeline on each {one}'s page shows, from the entries linked to it.
						{isCustomer && value === null && ` Not changed yet: it shows everything a ${one} owns.`}
					</p>
				</div>
				{isCustomer && value !== null && (
					<Button size="sm" variant="ghost" onClick={() => onChange(null)}>
						Back to default
					</Button>
				)}
			</div>
			{candidates.length === 0 ? (
				<p className="text-sm text-kumo-subtle">Nothing links to {collection.label.toLowerCase()} yet. Add a "Link to entry" field to another collection that points here.</p>
			) : (
				<ul className="divide-y divide-kumo-hairline rounded-lg ring-1 ring-kumo-hairline">
					{candidates.map(({ collection: from, paths, dates }) => {
						const source = sources.find((s) => s.collection === from.slug);
						const first = dates.find((f) => f.indexed) ?? dates[0];
						const pathKey = (path: string[]) => path.join("/");
						return (
							<li key={from.slug} className="flex flex-col gap-3 px-4 py-3">
								<div className="flex flex-wrap items-center justify-between gap-2">
									{first ? (
										<Switch
											label={from.label}
											checked={!!source}
											onCheckedChange={(on) => set(from.slug, on ? { collection: from.slug, path: paths[0]!.path, date: first.slug, fallback: null } : null)}
										/>
									) : (
										<span className="text-sm text-kumo-default">{from.label}</span>
									)}
									{!first && <Badge variant="secondary">Needs a date field</Badge>}
									{first && paths.length === 1 && <span className="text-xs text-kumo-subtle">Linked by {paths[0]!.label}</span>}
								</div>
								{source && (
									<div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
										{paths.length > 1 && (
											<Select
												label="Linked by"
												hideLabel={false}
												className="w-full"
												value={pathKey(source.path)}
												onValueChange={(v) => v && set(from.slug, { ...source, path: String(v).split("/") })}
												items={paths.map((p) => ({ value: pathKey(p.path), label: p.label }))}
											/>
										)}
										<Select
											label="Date"
											hideLabel={false}
											className="w-full"
											value={source.date}
											onValueChange={(v) => v && set(from.slug, { ...source, date: String(v), fallback: source.fallback === v ? null : source.fallback })}
											items={dates.map((f) => ({ value: f.slug, label: f.label }))}
										/>
										{dates.length > 1 && (
											<Select
												label="If that is empty, use"
												hideLabel={false}
												className="w-full"
												value={source.fallback ?? NONE}
												onValueChange={(v) => set(from.slug, { ...source, fallback: !v || v === NONE ? null : String(v) })}
												items={[{ value: NONE, label: "Nothing" }, ...dates.filter((f) => f.slug !== source.date).map((f) => ({ value: f.slug, label: f.label }))]}
											/>
										)}
									</div>
								)}
							</li>
						);
					})}
				</ul>
			)}
		</div>
	);
}
