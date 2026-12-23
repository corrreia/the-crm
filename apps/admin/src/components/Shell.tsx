import { Button, DropdownMenu, Loader, Sidebar } from "@cloudflare/kumo";
import {
	CaretDownIcon,
	EnvelopeSimpleIcon,
	GearSixIcon,
	KeyIcon,
	MagnifyingGlassIcon,
	MoonIcon,
	PlugsConnectedIcon,
	SignOutIcon,
	SquaresFourIcon,
	StackIcon,
	SunIcon,
	UserCircleIcon,
	UsersThreeIcon,
} from "@phosphor-icons/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Outlet, useRouter, useRouterState } from "@tanstack/react-router";
import { useCallback, useState } from "react";
import { ApiError, api, errorMessage } from "../lib/api";
import { ACCESS_SIGN_OUT, signOut as endSession } from "../lib/auth";
import { appQuery, bySortOrder, can, href, ROLE_LABEL, searchPlaceholder, SETTINGS_SECTIONS } from "../lib/app";
import { useHotkey } from "../lib/hooks";
import { iconFor } from "../lib/icons";
import type { AppData, Collection } from "../lib/types";
import { Avatar } from "./Avatar";
import { LogoMark } from "./Logo";
import { BreadcrumbBar, BreadcrumbProvider } from "./Breadcrumbs";
import { SearchPalette } from "./SearchPalette";

type Mode = "light" | "dark";

function currentMode(): Mode {
	return document.documentElement.getAttribute("data-mode") === "dark" ? "dark" : "light";
}

function useTheme() {
	const [mode, setMode] = useState<Mode>(currentMode);
	const toggle = useCallback(() => {
		const next: Mode = currentMode() === "dark" ? "light" : "dark";
		document.documentElement.setAttribute("data-mode", next);
		try {
			localStorage.setItem("crm-theme", next);
		} catch {
			// Private mode: the choice lasts for this page only.
		}
		setMode(next);
	}, []);
	return { mode, toggle };
}

function isActive(pathname: string, target: string): boolean {
	if (target === "/") return pathname === "/";
	return pathname === target || pathname.startsWith(`${target}/`);
}

function groupCollections(collections: Collection[]) {
	const sorted = [...collections].sort((a, b) => (a.scope === "customer" ? -1 : b.scope === "customer" ? 1 : bySortOrder(a, b)));
	const top: Collection[] = [];
	const groups = new Map<string, Collection[]>();
	for (const c of sorted) {
		if (c.scope === "customer" || !c.group) top.push(c);
		else groups.set(c.group, [...(groups.get(c.group) ?? []), c]);
	}
	return { top, groups: [...groups.entries()] };
}

function Nav({ app, pathname }: { app: AppData; pathname: string }) {
	const { top, groups } = groupCollections(app.collections);
	const admin = can(app.user.role, "admin");
	const item = (c: Collection) => {
		const to = href.list(c.slug);
		return (
			<Sidebar.MenuButton key={c.slug} href={to} icon={iconFor(c.icon)} active={isActive(pathname, to)} tooltip={c.label}>
				{c.label}
			</Sidebar.MenuButton>
		);
	};
	return (
		<>
			<Sidebar.Group>
				<Sidebar.Menu>
					<Sidebar.MenuButton href="/" icon={SquaresFourIcon} active={pathname === "/"} tooltip="Dashboard">
						Dashboard
					</Sidebar.MenuButton>
					{top.map(item)}
				</Sidebar.Menu>
			</Sidebar.Group>
			{groups.map(([label, cs]) => (
				<Sidebar.Group key={label}>
					<Sidebar.GroupLabel>{label}</Sidebar.GroupLabel>
					<Sidebar.Menu>{cs.map(item)}</Sidebar.Menu>
				</Sidebar.Group>
			))}
			{app.plugins.pages.length > 0 && (
				<Sidebar.Group>
					<Sidebar.GroupLabel>Apps</Sidebar.GroupLabel>
					<Sidebar.Menu>
						{app.plugins.pages.map((p) => {
							const to = href.pluginPage(p.pluginId, p.path);
							return (
								<Sidebar.MenuButton key={to} href={to} icon={iconFor(p.icon, PlugsConnectedIcon)} active={isActive(pathname, to)} tooltip={p.label}>
									{p.label}
								</Sidebar.MenuButton>
							);
						})}
					</Sidebar.Menu>
				</Sidebar.Group>
			)}
			{admin && (
				<Sidebar.Group>
					<Sidebar.GroupLabel>Settings</Sidebar.GroupLabel>
					<Sidebar.Menu>
						{SETTINGS_SECTIONS.map(({ slug, label }) => (
							<Sidebar.MenuButton key={slug} href={`/settings/${slug}`} icon={SETTINGS_ICONS[slug]} active={isActive(pathname, `/settings/${slug}`)} tooltip={label}>
								{label}
							</Sidebar.MenuButton>
						))}
					</Sidebar.Menu>
				</Sidebar.Group>
			)}
		</>
	);
}

function UserMenu({ app }: { app: AppData }) {
	const { mode, toggle } = useTheme();
	const router = useRouter();
	const queryClient = useQueryClient();
	const signOut = async () => {
		if (app.access) return window.location.assign(ACCESS_SIGN_OUT);
		try {
			await endSession();
		} finally {
			queryClient.clear();
			window.location.assign("/login");
		}
	};
	const name = app.user.name ?? app.user.email;
	return (
		<DropdownMenu>
			<DropdownMenu.Trigger
				render={
					<Button variant="ghost" size="sm" className="gap-2" aria-label={name}>
						<Avatar name={name} size="sm" />
						<span className="hidden max-w-40 truncate sm:inline">{name}</span>
						<CaretDownIcon className="size-3.5 text-kumo-subtle" />
					</Button>
				}
			/>
			<DropdownMenu.Content align="end" className="min-w-60">
				<DropdownMenu.Group>
					<DropdownMenu.Label>
						<span className="block truncate font-medium text-kumo-default">{name}</span>
						<span className="block truncate text-xs font-normal text-kumo-subtle">
							{app.user.email} · {ROLE_LABEL[app.user.role]}
						</span>
					</DropdownMenu.Label>
				</DropdownMenu.Group>
				<DropdownMenu.Separator />
				<DropdownMenu.Item icon={UserCircleIcon} onClick={() => router.navigate({ href: "/account" })}>
					Your account
				</DropdownMenu.Item>
				<DropdownMenu.Item icon={mode === "dark" ? SunIcon : MoonIcon} onClick={toggle}>
					{mode === "dark" ? "Light mode" : "Dark mode"}
				</DropdownMenu.Item>
				<DropdownMenu.Separator />
				<DropdownMenu.Item icon={SignOutIcon} variant="danger" onClick={signOut}>
					Sign out
				</DropdownMenu.Item>
			</DropdownMenu.Content>
		</DropdownMenu>
	);
}

const SETTINGS_ICONS: Record<(typeof SETTINGS_SECTIONS)[number]["slug"], typeof GearSixIcon> = {
	general: GearSixIcon,
	collections: StackIcon,
	users: UsersThreeIcon,
	email: EnvelopeSimpleIcon,
	tokens: KeyIcon,
	plugins: PlugsConnectedIcon,
};

function ShellLayout({ app }: { app: AppData }) {
	const pathname = useRouterState({ select: (s) => s.location.pathname });
	const [searchOpen, setSearchOpen] = useState(false);
	useHotkey("k", () => setSearchOpen((o) => !o));

	return (
		// As EmDash: the provider fills the window and only <main> scrolls, so the sidebar always reaches the bottom.
		<Sidebar.Provider
			defaultOpen
			collapsible="offcanvas"
			mobileBreakpoint={768}
			style={{ height: "100svh", minHeight: 0, overflow: "hidden" }}
		>
			<Sidebar aria-label="Navigation">
				<Sidebar.Header className="px-4">
					<a href="/" className="flex min-w-0 items-center gap-2.5">
						<LogoMark className="size-6" />
						<span className="truncate text-sm font-semibold text-kumo-default">{app.workspace.name || app.settings.name}</span>
					</a>
				</Sidebar.Header>
				<Sidebar.Content>
					<Nav app={app} pathname={pathname} />
				</Sidebar.Content>
			</Sidebar>
			<BreadcrumbProvider>
			<div className="flex min-w-0 flex-1 flex-col overflow-hidden">
				{/* h-[58px] and border-kumo-line are Sidebar.Header's, so the two rows line up. */}
				<header className="flex h-[58px] shrink-0 items-center gap-3 border-b border-kumo-line bg-kumo-base px-4 md:px-6">
					<Sidebar.Trigger className="shrink-0" />
					<button
						type="button"
						onClick={() => setSearchOpen(true)}
						className="flex h-9 w-full max-w-md items-center gap-2 rounded-lg bg-kumo-recessed px-3 text-sm text-kumo-subtle outline-none hover:bg-kumo-tint focus-visible:ring-2 focus-visible:ring-kumo-brand"
					>
						<MagnifyingGlassIcon className="size-4" />
						<span className="flex-1 text-left">{searchPlaceholder(app.collections)}</span>
						<kbd className="hidden rounded border border-kumo-line px-1.5 py-0.5 text-[10px] sm:inline">Ctrl K</kbd>
					</button>
					<div className="ms-auto flex shrink-0 items-center">
						<UserMenu app={app} />
					</div>
				</header>
				{/* Where you are, as in EmDash's header: a trail each page can name. */}
				<nav aria-label="Breadcrumb" className="flex h-11 shrink-0 items-center border-b border-kumo-line bg-kumo-base px-4 md:px-6">
					<BreadcrumbBar app={app} />
				</nav>
				<main className="min-h-0 flex-1 overflow-y-auto bg-kumo-canvas">
					<Outlet />
				</main>
			</div>
			</BreadcrumbProvider>
			<SearchPalette open={searchOpen} onOpenChange={setSearchOpen} />
		</Sidebar.Provider>
	);
}

export function Shell() {
	const app = useQuery(appQuery);
	if (app.data) return <ShellLayout app={app.data} />;
	if (app.error && !(app.error instanceof ApiError && app.error.status === 401)) {
		return (
			<div className="flex min-h-screen flex-col items-center justify-center gap-4 bg-kumo-canvas p-6 text-center">
				<LogoMark className="size-10" />
				<div>
					<h1 className="text-lg font-semibold text-kumo-default">Can't open the-crm</h1>
					<p className="mt-1 text-sm text-kumo-subtle">{errorMessage(app.error)}</p>
				</div>
				<Button variant="secondary" onClick={() => app.refetch()}>
					Try again
				</Button>
			</div>
		);
	}
	return (
		<div className="flex min-h-screen items-center justify-center bg-kumo-canvas">
			<Loader size={24} />
		</div>
	);
}
