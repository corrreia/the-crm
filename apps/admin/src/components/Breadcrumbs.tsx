import { Breadcrumbs } from "@cloudflare/kumo";
import { useRouterState } from "@tanstack/react-router";
import { createContext, type ReactNode, useContext, useLayoutEffect, useMemo, useState } from "react";
import { customerCollection, href, SETTINGS_SECTIONS, useApp } from "../lib/app";
import { useEntryTitle } from "./EntryPicker";
import type { AppData } from "../lib/types";

export interface Crumb {
	/** `undefined` while the page loads the name. */
	label: string | undefined;
	/** Every crumb but the last links somewhere. */
	href?: string;
}

interface Claim {
	pathname: string;
	trail: Crumb[];
}

const SetterContext = createContext<{ pathname: string; setClaim: (fn: (c: Claim | null) => Claim | null) => void } | null>(null);
const ClaimContext = createContext<Crumb[] | null>(null);

/**
 * As in EmDash: holds the current page's claim on the trail. A claim made
 * under another pathname is ignored, so a page that is leaving cannot leave
 * its name behind on the next one.
 */
export function BreadcrumbProvider({ children }: { children: ReactNode }) {
	const pathname = useRouterState({ select: (s) => s.location.pathname });
	const [claim, setClaim] = useState<Claim | null>(null);
	const setter = useMemo(() => ({ pathname, setClaim }), [pathname]);
	return (
		<SetterContext.Provider value={setter}>
			<ClaimContext.Provider value={claim?.pathname === pathname ? claim.trail : null}>{children}</ClaimContext.Provider>
		</SetterContext.Provider>
	);
}

/** The page names its whole trail, such as an entry under its customer. */
export function useBreadcrumbs(trail: Crumb[]) {
	const context = useContext(SetterContext);
	const key = JSON.stringify(trail);
	useLayoutEffect(() => {
		if (!context) return;
		const claim: Claim = { pathname: context.pathname, trail: JSON.parse(key) as Crumb[] };
		context.setClaim(() => claim);
		return () => context.setClaim((current) => (current === claim ? null : current));
	}, [context, key]);
}

/**
 * The trail a path has before its page says anything. Only an entry's own
 * name is left loading (`undefined`): its page claims the trail once it has
 * the entry, or the error in its place.
 */
function trailFor(app: AppData, pathname: string): Crumb[] {
	const parts = pathname.split("/").filter(Boolean).map(decodeURIComponent);
	const collection = (slug: string | undefined) => app.collections.find((c) => c.slug === slug);
	if (!parts.length) return [{ label: "Dashboard" }];

	if (parts[0] === "c") {
		const c = collection(parts[1]);
		if (!c) return [{ label: "Not found" }];
		if (parts.length === 2) return [{ label: c.label }];
		return [{ label: c.label, href: href.list(c.slug) }, { label: parts[2] === "new" ? `New ${c.labelSingular.toLowerCase()}` : undefined }];
	}
	if (parts[0] === "p") {
		const pluginPath = `/${parts.slice(2).join("/")}`;
		const page = app.plugins.pages.find((p) => p.pluginId === parts[1] && p.path === pluginPath);
		return [{ label: page?.label ?? parts[1] }];
	}
	if (parts[0] === "account") return [{ label: "Your account" }];
	if (parts[0] === "settings") {
		const trail: Crumb[] = [{ label: "Settings", href: "/settings/general" }];
		const section = SETTINGS_SECTIONS.find((s) => s.slug === parts[1]);
		if (!section) return [...trail, { label: "Not found" }];
		if (parts.length === 2) return [...trail, { label: section.label }];
		const sectionCrumb = { label: section.label, href: `/settings/${section.slug}` };
		// A collection's name is known now; a plugin's settings page names its plugin when it has loaded.
		if (section.slug === "collections") return [...trail, sectionCrumb, { label: collection(parts[2])?.label ?? "Not found" }];
		return [...trail, sectionCrumb, { label: undefined }];
	}
	return [{ label: "Not found" }];
}

/**
 * Customers › <customer>: where everything a customer owns sits in the
 * trail. Pass the title when the page already has it; otherwise it loads.
 */
export function useCustomerCrumbs(customerId: string | null | undefined, title?: string): Crumb[] {
	const app = useApp();
	const customers = customerCollection(app.collections);
	const loaded = useEntryTitle(customers?.slug, title === undefined ? customerId : null);
	if (!customers || !customerId) return [];
	return [
		{ label: customers.label, href: href.list(customers.slug) },
		{ label: title ?? loaded.data ?? (loaded.isError ? customerId : undefined), href: href.entry(customers.slug, customerId) },
	];
}

/** A page's claim on the trail, for pages that render it only in some states. */
export function BreadcrumbClaim({ trail }: { trail: Crumb[] }) {
	useBreadcrumbs(trail);
	return null;
}

/** The second bar's trail: the page's claim, or what the path says. */
export function BreadcrumbBar({ app }: { app: AppData }) {
	const pathname = useRouterState({ select: (s) => s.location.pathname });
	const claim = useContext(ClaimContext);
	const trail = claim ?? trailFor(app, pathname);
	return (
		<Breadcrumbs size="sm" className="min-w-0">
			{trail.map((crumb, i) => {
				if (i === trail.length - 1) {
					return (
						<Breadcrumbs.Current key="current" loading={crumb.label === undefined}>
							<span className="block truncate">{crumb.label}</span>
						</Breadcrumbs.Current>
					);
				}
				// Only the last crumb is the current page; one above it without a link is still just a level.
				const label = <span className="block max-w-56 truncate">{crumb.label ?? "…"}</span>;
				return [
					crumb.href ? (
						<Breadcrumbs.Link key={`link:${i}`} href={crumb.href}>
							{label}
						</Breadcrumbs.Link>
					) : (
						<span key={`text:${i}`} className="flex shrink-0 items-center text-kumo-subtle">
							{label}
						</span>
					),
					<Breadcrumbs.Separator key={`separator:${i}`} />,
				];
			})}
		</Breadcrumbs>
	);
}
