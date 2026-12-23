import { childCollections, listFields, sortedFields } from "./app";
import type { AppData, Collection, Field, PluginPanel } from "./types";

export const OVERVIEW = "overview";
export const HIDDEN = "hidden";
/** The tab for a customer's collections that have no group. */
export const RECORDS = "Records";

export function panelKey(p: { pluginId: string; id: string }): string {
	return `${p.pluginId}/${p.id}`;
}

/** Fields shown large at the top of an entry's page: the chosen ones, else the list's columns after the title. */
export function highlightFields(c: Collection): Field[] {
	const bySlug = new Map(c.fields.map((f) => [f.slug, f]));
	const chosen = c.layout.highlights.map((s) => bySlug.get(s)).filter((f): f is Field => !!f);
	if (chosen.length) return chosen;
	return listFields(c)
		.filter((f) => f.slug !== c.titleField && f.type !== "longText" && f.type !== "json" && f.type !== "file")
		.slice(0, 4);
}

/** Every field not already in the highlights, in order. */
export function detailFields(c: Collection): Field[] {
	const shown = new Set(highlightFields(c).map((f) => f.slug));
	return sortedFields(c).filter((f) => !shown.has(f.slug) && f.slug !== c.titleField);
}

export interface PlacedPanel extends PluginPanel {
	place: string;
}

/**
 * The panels a collection's pages show, in the layout's order, each with
 * its place. Panels the layout does not mention follow, in their plugin's
 * home tab when the collection is the customers' and that tab exists.
 */
export function placedPanels(app: AppData, c: Collection): PlacedPanel[] {
	const panels = app.plugins.panels.filter((p) => p.collections.includes(c.slug));
	const byKey = new Map(panels.map((p) => [panelKey(p), p]));
	const tabs = c.scope === "customer" ? new Set(customerTabs(app).map((t) => t.id)) : new Set<string>();
	const out: PlacedPanel[] = [];
	for (const { key, place } of c.layout.panels) {
		const p = byKey.get(key);
		if (!p) continue;
		byKey.delete(key);
		out.push({ ...p, place: place === HIDDEN || tabs.has(place) ? place : OVERVIEW });
	}
	for (const p of byKey.values()) out.push({ ...p, place: p.home && tabs.has(p.home) ? p.home : OVERVIEW });
	return out;
}

export interface CustomerTab {
	id: string;
	label: string;
	collections: Collection[];
}

/** The customer page's tabs: the overview, then one per group of the collections a customer owns. */
export function customerTabs(app: AppData): CustomerTab[] {
	const groups = new Map<string, Collection[]>();
	for (const c of childCollections(app.collections)) {
		const g = c.group ?? RECORDS;
		groups.set(g, [...(groups.get(g) ?? []), c]);
	}
	// Collections without a group are the plainest records: their tab goes last.
	const ordered = [...groups].sort(([a], [b]) => Number(a === RECORDS) - Number(b === RECORDS));
	return [{ id: OVERVIEW, label: "Overview", collections: [] }, ...ordered.map(([g, collections]) => ({ id: g, label: g, collections }))];
}
