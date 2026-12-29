import type { Collection, Field, TimelineSource } from "./types";

/** The step of a timeline path for the customer an entry belongs to. */
const BELONGS_TO = "customerId";

export function dateFields(c: Collection): Field[] {
	return [...c.fields].sort((a, b) => a.sortOrder - b.sortOrder).filter((f) => f.type === "date" || f.type === "datetime");
}

interface Step {
	step: string;
	label: string;
	target: string;
}

function stepsFrom(c: Collection, collections: Collection[]): Step[] {
	const customers = collections.find((x) => x.scope === "customer");
	const out: Step[] = c.scope === "child" && customers ? [{ step: BELONGS_TO, label: customers.labelSingular, target: customers.slug }] : [];
	for (const f of c.fields) if (f.type === "reference" && f.target) out.push({ step: f.slug, label: f.label, target: f.target });
	return out;
}

export interface TimelineCandidate {
	collection: Collection;
	/** Every way from its entries to the page, the shortest first. */
	paths: Array<{ path: string[]; label: string }>;
	dates: Field[];
}

/** The collections whose entries lead to this one's, directly or by way of one entry in between. */
export function timelineCandidates(collections: Collection[], page: Collection): TimelineCandidate[] {
	return collections.flatMap((collection) => {
		const first = stepsFrom(collection, collections);
		const direct = first.filter((s) => s.target === page.slug).map((s) => ({ path: [s.step], label: s.label }));
		const through = first.flatMap((a) => {
			const between = collections.find((c) => c.slug === a.target);
			if (!between || between.slug === page.slug) return [];
			return stepsFrom(between, collections)
				.filter((b) => b.target === page.slug)
				.map((b) => ({ path: [a.step, b.step], label: `${a.label} → ${b.label}` }));
		});
		const paths = [...direct, ...through];
		return paths.length ? [{ collection, paths, dates: dateFields(collection) }] : [];
	});
}

/** What a page shows before anybody chooses: a customer's own records by their timeline dates; nothing elsewhere. */
export function defaultSources(collections: Collection[], page: Collection): TimelineSource[] {
	if (page.scope !== "customer") return [];
	return collections.flatMap((c) =>
		c.scope === "child" && c.layout.timelineField ? [{ collection: c.slug, path: [BELONGS_TO], date: c.layout.timelineField, fallback: null }] : [],
	);
}
