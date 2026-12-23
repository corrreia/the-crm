import { useQuery } from "@tanstack/react-query";
import { api, withQuery } from "./api";
import type { AppData, Collection, Field, Role } from "./types";

export const appQuery = { queryKey: ["app"], queryFn: () => api<AppData>("/api/app") } as const;

/** The signed-in app's data. Only call below the shell, which waits for it. */
export function useApp(): AppData {
	const { data } = useQuery(appQuery);
	if (!data) throw new Error("useApp() used before the app loaded");
	return data;
}

const ROLE_LEVEL: Record<Role, number> = { viewer: 10, member: 30, manager: 40, admin: 50 };
export const ROLES: Role[] = ["viewer", "member", "manager", "admin"];
export const ROLE_LABEL: Record<Role, string> = { viewer: "Viewer", member: "Member", manager: "Manager", admin: "Admin" };
export const ROLE_HELP: Record<Role, string> = {
	viewer: "Reads entries",
	member: "Creates, edits, trashes and restores entries",
	manager: "Also deletes entries for good",
	admin: "Also manages fields, people, tokens, plugins and settings",
};

export function can(role: Role, min: Role): boolean {
	return ROLE_LEVEL[role] >= ROLE_LEVEL[min];
}

export function useCan(min: Role): boolean {
	return can(useApp().user.role, min);
}

export function useCollection(slug: string | undefined): Collection | undefined {
	return useApp().collections.find((c) => c.slug === slug);
}

export function customerCollection(collections: Collection[]): Collection | undefined {
	return collections.find((c) => c.scope === "customer");
}

/** "Search customers, contacts, notes…", from what this workspace actually keeps. */
export function searchPlaceholder(collections: Collection[]): string {
	const labels = [...collections].sort(bySortOrder).slice(0, 3).map((c) => c.label.toLowerCase());
	return labels.length ? `Search ${labels.join(", ")}…` : "Search…";
}

export function childCollections(collections: Collection[]): Collection[] {
	return collections.filter((c) => c.scope === "child").sort(bySortOrder);
}

export function bySortOrder(a: { sortOrder: number }, b: { sortOrder: number }): number {
	return a.sortOrder - b.sortOrder;
}

export function sortedFields(c: Collection): Field[] {
	return [...c.fields].sort(bySortOrder);
}

/** Columns a list shows: the collection's choice, else its title and the next few fields. */
export function listFields(c: Collection): Field[] {
	const bySlug = new Map(c.fields.map((f) => [f.slug, f]));
	const chosen = c.listColumns.map((s) => bySlug.get(s)).filter((f): f is Field => !!f);
	if (chosen.length) return chosen;
	const fields = sortedFields(c).filter((f) => f.type !== "json" && f.type !== "longText");
	const title = c.titleField ? bySlug.get(c.titleField) : undefined;
	const rest = fields.filter((f) => f !== title);
	return (title ? [title, ...rest] : rest).slice(0, 4);
}

/** The settings pages, as the sidebar and the breadcrumb name them. */
export const SETTINGS_SECTIONS = [
	{ slug: "general", label: "General" },
	{ slug: "collections", label: "Fields & collections" },
	{ slug: "users", label: "People" },
	{ slug: "email", label: "Email" },
	{ slug: "tokens", label: "API tokens" },
	{ slug: "plugins", label: "Plugins" },
] as const;

export const href = {
	list: (collection: string, query?: Record<string, string | undefined>) => withQuery(`/c/${collection}`, query),
	entry: (collection: string, id: string) => `/c/${collection}/${encodeURIComponent(id)}`,
	newEntry: (collection: string, customer?: string | null) => withQuery(`/c/${collection}/new`, { customer: customer ?? undefined }),
	pluginPage: (pluginId: string, path: string) => `/p/${pluginId}${path.startsWith("/") ? path : `/${path}`}`,
};
