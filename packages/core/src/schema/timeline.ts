import { BELONGS_TO, CUSTOMERS, type CollectionDef, type TimelineSource } from "./types.js";

/** Steps from an entry to the page it shows on: itself, or by way of one entry in between. */
export const MAX_TIMELINE_STEPS = 2;

export function isDateField(def: CollectionDef, slug: unknown): slug is string {
	return def.fields.some((f) => f.slug === slug && (f.type === "date" || f.type === "datetime"));
}

/**
 * The collections a path passes through, from the source's to the page's,
 * or null if it does not lead there: each step is a reference field of the
 * collection it leaves, or the customer an entry belongs to.
 */
export function timelineRoute(get: (slug: string) => CollectionDef | null, page: string, source: Pick<TimelineSource, "collection" | "path">): CollectionDef[] | null {
	const first = get(source.collection);
	if (!first || !source.path.length || source.path.length > MAX_TIMELINE_STEPS) return null;
	const route = [first];
	for (const step of source.path) {
		const from = route[route.length - 1]!;
		const target = step === BELONGS_TO ? (from.scope === "child" ? CUSTOMERS : null) : from.fields.find((f) => f.slug === step && f.type === "reference")?.target;
		const next = target ? get(target) : null;
		if (!next) return null;
		route.push(next);
	}
	return route[route.length - 1]!.slug === page ? route : null;
}

/** The date that places a collection's entries on their customer's timeline: the chosen one, or the first date field. */
export function timelineField(def: CollectionDef): string | null {
	const dates = def.fields.filter((f) => isDateField(def, f.slug));
	const chosen = def.layout.timelineField;
	if (chosen === null) return null;
	if (chosen && dates.some((f) => f.slug === chosen)) return chosen;
	return (dates.find((f) => f.indexed) ?? dates[0])?.slug ?? null;
}

/** The timeline somebody set for a collection's pages, without what has been deleted since. Null: none was set. */
export function chosenTimeline(get: (slug: string) => CollectionDef | null, def: CollectionDef): TimelineSource[] | null {
	if (!def.layout.timeline) return null;
	return def.layout.timeline.flatMap((source) => {
		const from = get(source.collection);
		if (!from || !timelineRoute(get, def.slug, source)) return [];
		const [date, fallback] = [source.date, source.fallback].filter((slug) => isDateField(from, slug));
		return date ? [{ collection: source.collection, path: source.path, date, fallback: fallback ?? null }] : [];
	});
}

/** What a customer's page shows until somebody chooses: everything they own that has a date. */
export function defaultTimeline(collections: CollectionDef[]): TimelineSource[] {
	return collections.flatMap((c) => {
		const date = c.scope === "child" ? timelineField(c) : null;
		return date ? [{ collection: c.slug, path: [BELONGS_TO], date, fallback: null }] : [];
	});
}
