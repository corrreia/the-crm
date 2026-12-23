import { LinkProvider } from "@cloudflare/kumo";
import { createRootRoute, createRoute, createRouter, Outlet, redirect } from "@tanstack/react-router";
import { AppLink } from "./components/AppLink";
import { Shell } from "./components/Shell";
import { AccountPage } from "./pages/Account";
import { AuthorizePage } from "./pages/Authorize";
import { CollectionList } from "./pages/CollectionList";
import { Dashboard } from "./pages/Dashboard";
import { EntryPage, NewEntryPage } from "./pages/EntryPage";
import { LoginPage } from "./pages/Login";
import { NotFound } from "./pages/NotFound";
import { PluginPage } from "./pages/PluginPage";
import { CollectionSettingsPage, CollectionsSettings } from "./pages/settings/Collections";
import { EmailSettingsPage } from "./pages/settings/Email";
import { GeneralSettings } from "./pages/settings/General";
import { PluginSettingsPage } from "./pages/settings/PluginSettings";
import { PluginsSettings } from "./pages/settings/Plugins";
import { TokensSettings } from "./pages/settings/Tokens";
import { SetupPage } from "./pages/Setup";
import { UsersSettings } from "./pages/settings/Users";
import { AdminOnly } from "./pages/settings/AdminOnly";

const root = createRootRoute({
	component: () => (
		<LinkProvider component={AppLink}>
			<Outlet />
		</LinkProvider>
	),
});

const login = createRoute({ getParentRoute: () => root, path: "/login", component: LoginPage });
const setup = createRoute({ getParentRoute: () => root, path: "/setup", component: SetupPage });
const authorize = createRoute({ getParentRoute: () => root, path: "/oauth/authorize", component: AuthorizePage });
const shell = createRoute({ getParentRoute: () => root, id: "shell", component: Shell, notFoundComponent: () => <NotFound /> });

const at = (path: string, component: () => React.ReactNode) => createRoute({ getParentRoute: () => shell, path, component });
const admin = (path: string, Component: () => React.ReactNode) =>
	at(path, () => (
		<AdminOnly>
			<Component />
		</AdminOnly>
	));

const routeTree = root.addChildren([
	login,
	setup,
	authorize,
	shell.addChildren([
		at("/", Dashboard),
		at("/account", AccountPage),
		at("/c/$collection", CollectionList),
		at("/c/$collection/new", NewEntryPage),
		at("/c/$collection/$id", EntryPage),
		at("/p/$pluginId/$", PluginPage),
		createRoute({
			getParentRoute: () => shell,
			path: "/settings",
			beforeLoad: () => {
				throw redirect({ href: "/settings/general" });
			},
		}),
		admin("/settings/general", GeneralSettings),
		admin("/settings/collections", CollectionsSettings),
		admin("/settings/collections/$slug", CollectionSettingsPage),
		admin("/settings/users", UsersSettings),
		admin("/settings/email", EmailSettingsPage),
		admin("/settings/tokens", TokensSettings),
		admin("/settings/plugins", PluginsSettings),
		admin("/settings/plugins/$id", PluginSettingsPage),
	]),
]);

export const router = createRouter({ routeTree, defaultPreload: false, scrollRestoration: true });

declare module "@tanstack/react-router" {
	interface Register {
		router: typeof router;
	}
}
