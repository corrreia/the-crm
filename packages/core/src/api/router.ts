import { validateBlockResponse } from "@the-crm/blocks/server";
import { can, require as requirePermission, ROLE_NAMES, type Permission, type Principal, type TokenInfo } from "../auth/auth.js";
import { networkOf } from "../auth/limiter.js";
import type { ListQuery } from "../entries/table.js";
import { CrmError } from "../db/driver.js";
import { fileResponse, MAX_FILE_BYTES } from "../files/files.js";
import { testEmail } from "../email/messages.js";
import type { InvocationScope } from "../plugins/context.js";
import { accessOf, type InstalledPlugin } from "../plugins/manager.js";
import type { EntryUi, PluginManifest } from "../plugins/types.js";
import type { CollectionDef, FieldDef } from "../schema/types.js";
import type { WorkspaceRuntime } from "../workspace/runtime.js";
import { isRecord } from "../util.js";
import { accountRoutes, setupRoutes, signInView, userView } from "./auth.js";
import { CSRF_HEADER, errorResponse, json, MAX_BODY_BYTES, ok, readBytes, readJson, readText, USER_HEADER } from "./http.js";
import { callTool, handleMcp, type McpHost, pluginTools } from "./mcp.js";
import { authenticateHeader, OAUTH_CORS, oauthConsent, oauthPublic, WELL_KNOWN, wellKnown } from "./oauth.js";
import { inputSchema, openApiDocument } from "./openapi.js";

export const API_BASE = "/api";

export { EMAIL_HEADER, errorResponse, json, USER_HEADER } from "./http.js";

const MCP_PATH = "/api/mcp";
/**
 * The API for apps a person let in with OAuth. A path of its own, so that one
 * behind Cloudflare Access can be opened without the rest. It never reads a
 * session, and reaches no more than an assistant can: nothing that hands out access.
 */
const CONNECT = "connect";
const CONNECT_PATH = `${API_BASE}/${CONNECT}/`;
const CONNECT_AREAS = new Set(["entries", "files", "search", "dashboard", "schema", "settings", "tools"]);
/** What a caller nobody knows yet may send. */
const MAX_OAUTH_BYTES = 64 * 1024;
const MAX_PUBLIC_BYTES = 1024 * 1024;

/** Plugin routes also take plain HTML form posts, so a website's form can point straight at them. */
async function readInput(request: Request, max: number): Promise<Record<string, unknown>> {
	const type = request.headers.get("content-type") ?? "";
	if (type.startsWith("application/x-www-form-urlencoded") || type.startsWith("multipart/form-data")) {
		const bytes = await readBytes(request, max);
		const form = await new Response(bytes, { headers: { "content-type": type } }).formData().catch(() => {
			throw new CrmError("INVALID_FORM", "Request body is not a valid form", 400);
		});
		const input: Record<string, unknown> = {};
		for (const [key, value] of form) if (typeof value === "string") input[key] = value;
		return input;
	}
	return readJson(request, max);
}

function scopeOf(ctx: Ctx): InvocationScope {
	return { origin: { source: "api", userId: ctx.principal?.user.id ?? null, ...(ctx.via && { via: ctx.via }) }, depth: 0 };
}

function callerOf(principal: Principal | null) {
	return principal ? { id: principal.user.id, email: principal.user.email, name: principal.user.name, role: principal.user.role } : null;
}

// ── Views ──

function tokenView(token: TokenInfo) {
	return {
		id: token.id,
		name: token.name,
		prefix: token.prefix,
		scopes: token.scopes,
		connection: token.connection,
		userId: token.userId,
		createdAt: token.createdAt,
		expiresAt: token.expiresAt,
		lastUsedAt: token.lastUsedAt,
	};
}

function fieldView(field: FieldDef) {
	return {
		slug: field.slug,
		label: field.label,
		type: field.type,
		required: field.required,
		unique: field.unique,
		indexed: field.indexed,
		searchable: field.searchable,
		defaultValue: field.defaultValue,
		options: field.options,
		target: field.target,
		min: field.min,
		max: field.max,
		description: field.description,
		system: field.system,
		plugin: field.plugin,
		sortOrder: field.sortOrder,
	};
}

function collectionView(def: CollectionDef) {
	return {
		slug: def.slug,
		label: def.label,
		labelSingular: def.labelSingular,
		description: def.description,
		icon: def.icon,
		scope: def.scope,
		group: def.group,
		titleField: def.titleField,
		listColumns: def.listColumns,
		system: def.system,
		plugin: def.plugin,
		sortOrder: def.sortOrder,
		layout: layoutView(def),
		fields: def.fields.map(fieldView),
	};
}

/** The stored layout with fields that no longer exist dropped, and the timeline field worked out. */
function layoutView(def: CollectionDef) {
	const known = new Set(def.fields.map((f) => f.slug));
	return {
		highlights: def.layout.highlights.filter((h) => known.has(h)),
		panels: def.layout.panels,
		timelineField: timelineField(def),
	};
}

/** The date that places a collection's entries on a customer's timeline: the chosen one, or the first date field. */
function timelineField(def: CollectionDef): string | null {
	const dates = def.fields.filter((f) => f.type === "date" || f.type === "datetime");
	const chosen = def.layout.timelineField;
	if (chosen === null) return null;
	if (chosen && dates.some((f) => f.slug === chosen)) return chosen;
	return (dates.find((f) => f.indexed) ?? dates[0])?.slug ?? null;
}

function pagesOf(m: PluginManifest) {
	return (m.admin.pages ?? []).map((p) => ({ pluginId: m.id, path: p.path, label: p.label, icon: p.icon ?? null }));
}

function widgetsOf(m: PluginManifest) {
	return (m.admin.widgets ?? []).map((w) => ({ pluginId: m.id, id: w.id, title: w.title, size: w.size ?? "half" }));
}

function panelsOf(m: PluginManifest) {
	return (m.admin.panels ?? []).map((p) => ({ pluginId: m.id, id: p.id, title: p.title, collections: p.collections }));
}

/** The group of the first collection a plugin brings, or extends with fields: where its panels belong by default. */
function homeGroup(rt: WorkspaceRuntime, m: PluginManifest): string | null {
	const slugs = [...(m.schema.collections ?? []).map((c) => c.slug), ...Object.keys(m.schema.fields ?? {})];
	for (const slug of slugs) {
		const def = rt.schema.get(slug);
		if (def?.group) return def.group;
	}
	return null;
}

function actionsOf(m: PluginManifest) {
	return (m.admin.actions ?? []).map((a) => ({
		pluginId: m.id,
		id: a.id,
		label: a.label,
		collections: a.collections,
		icon: a.icon ?? null,
		confirm: a.confirm ?? null,
		danger: a.danger === true,
	}));
}

function pluginView(rt: WorkspaceRuntime, plugin: InstalledPlugin) {
	const m = plugin.manifest;
	return {
		id: m.id,
		name: m.name,
		version: m.version,
		description: m.description ?? null,
		author: m.author ?? null,
		sandboxed: plugin.source === "sandboxed",
		enabled: plugin.status === "active",
		capabilities: m.capabilities,
		access: accessOf(m),
		hooks: m.hooks.map((h) => h.name),
		routes: m.routes.map((r) => r.name).filter((r) => r !== "admin"),
		tools: m.mcp.tools.map((t) => ({ name: t.name, description: t.description, destructive: t.destructive })),
		pages: pagesOf(m),
		widgets: widgetsOf(m),
		panels: panelsOf(m),
		actions: actionsOf(m),
		alerts: m.admin.alerts?.collections ?? [],
		schema: {
			collections: (m.schema.collections ?? []).map((c) => c.slug),
			fields: Object.entries(m.schema.fields ?? {}).flatMap(([collection, fields]) => fields.map((f) => `${collection}.${f.slug}`)),
		},
		hasSettings: Object.keys(m.settings).length > 0,
		update: rt.plugins.updateFor(plugin),
		installedAt: plugin.installedAt,
	};
}

function listQuery(url: URL): ListQuery {
	const p = url.searchParams;
	return {
		limit: p.has("limit") ? Number(p.get("limit")) : undefined,
		cursor: p.get("cursor") ?? undefined,
		sort: p.get("sort") ?? undefined,
		order: p.get("order") ?? undefined,
		q: p.get("q") ?? undefined,
		customerId: p.get("customer") ?? undefined,
		filter: p.get("filter") ?? undefined,
		trash: p.get("trash") === "1" || p.get("trash") === "true",
	};
}

// ── Router ──

interface Ctx {
	rt: WorkspaceRuntime;
	request: Request;
	url: URL;
	principal: Principal | null;
	/** Path segments after /api. */
	parts: string[];
	/** Set when an assistant's tool call makes this request, or it came through /api/connect. */
	via?: "mcp" | "connect";
}

function need(ctx: Ctx, permission: Permission): Principal {
	return requirePermission(ctx.principal, permission);
}

async function authenticate(rt: WorkspaceRuntime, request: Request): Promise<{ principal: Principal | null; viaCookie: boolean }> {
	const header = request.headers.get("authorization");
	if (header) {
		const match = /^Bearer\s+(\S+)$/i.exec(header);
		if (!match) throw new CrmError("INVALID_TOKEN", "Use Authorization: Bearer <token>", 401);
		const principal = await rt.auth.authenticate(match[1]!);
		const { pathname } = new URL(request.url);
		if (principal.clientId && pathname !== MCP_PATH && !pathname.startsWith(CONNECT_PATH)) {
			throw new CrmError("FORBIDDEN", `This connection only works at ${MCP_PATH} and under ${CONNECT_PATH}`, 403);
		}
		return { principal, viaCookie: false };
	}
	const userId = request.headers.get(USER_HEADER);
	return { principal: userId ? rt.auth.session(userId) : null, viaCookie: !!userId };
}

/** Serve the API, under /api. docs/api.md describes it. */
export async function handleRequest(rt: WorkspaceRuntime, request: Request): Promise<Response> {
	const url = new URL(request.url);
	if (url.pathname !== MCP_PATH) return handle(rt, request, url);
	if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: OAUTH_CORS });
	const response = await handle(rt, request, url);
	for (const [k, v] of Object.entries(OAUTH_CORS)) response.headers.set(k, v);
	// An assistant without a valid token learns here that it can ask a person for one.
	if (response.status === 401) response.headers.set("www-authenticate", authenticateHeader(url));
	return response;
}

async function handle(rt: WorkspaceRuntime, request: Request, url: URL): Promise<Response> {
	try {
		if (url.pathname.startsWith(WELL_KNOWN)) return wellKnown(url) ?? errorResponse("NOT_FOUND", "Not found", 404);
		if (url.pathname !== API_BASE && !url.pathname.startsWith(`${API_BASE}/`)) {
			return errorResponse("NOT_FOUND", "Not found", 404);
		}
		const parts = url.pathname
			.slice(API_BASE.length)
			.split("/")
			.filter(Boolean)
			.map((s) => decodeURIComponent(s));

		// Plugin routes decide their own access; public ones need no session.
		if (parts[0] === "plugins" && parts[2] === "routes" && parts.length >= 4) return await pluginRoute(rt, request, url, parts);

		if (parts[0] === "oauth" && parts.length === 2) {
			const response = await oauthPublic(rt, request, url, parts[1], () => readText(request, MAX_OAUTH_BYTES));
			if (response) return response;
		}

		if (parts[0] === CONNECT) {
			if (!request.headers.has("authorization")) throw new CrmError("NOT_AUTHENTICATED", "Use Authorization: Bearer <token>", 401);
			const { principal } = await authenticate(rt, request);
			if (!CONNECT_AREAS.has(parts[1] ?? "")) throw new CrmError("NOT_FOUND", `No route ${request.method} ${url.pathname}`, 404);
			return await route({ rt, request, url, principal, parts: parts.slice(1), via: "connect" });
		}

		const { principal, viaCookie } = await authenticate(rt, request);
		if (viaCookie && request.method !== "GET" && request.method !== "HEAD" && request.headers.get(CSRF_HEADER) !== "1") {
			// Cookie-authenticated writes must prove they come from the app, not a cross-site form.
			return errorResponse("CSRF_REJECTED", "Missing X-CRM-Request header", 403);
		}
		return await route({ rt, request, url, principal, parts });
	} catch (error) {
		return toErrorResponse(rt, error);
	}
}

function toErrorResponse(rt: WorkspaceRuntime, error: unknown): Response {
	if (error instanceof CrmError) return errorResponse(error.code, error.message, error.status, error.details);
	rt.log({ level: "error", message: "Unhandled API error", data: error instanceof Error ? (error.stack ?? error.message) : String(error) });
	return errorResponse("INTERNAL_ERROR", "Something went wrong", 500);
}

const notFound = (ctx: Ctx) => new CrmError("NOT_FOUND", `No route ${ctx.request.method} ${ctx.url.pathname}`, 404);

async function route(ctx: Ctx): Promise<Response> {
	const { rt, request, parts } = ctx;
	const method = request.method;
	const [a, b, c] = parts;

	// ── Without a session ──
	if (a === "setup" || a === "sign-in" || (a === "invites" && b && !c && method === "GET")) {
		if (!rt.limiter.allow(`open:${networkOf(request.headers.get("cf-connecting-ip") ?? "")}`)) throw new CrmError("RATE_LIMITED", "Too many attempts. Wait a minute.", 429);
	}
	if (a === "setup") {
		const response = await setupRoutes(rt, request, parts);
		if (response) return response;
		throw notFound(ctx);
	}
	if (!rt.isProvisioned()) throw new CrmError("NOT_SET_UP", "This workspace is not set up yet", 503);
	if (a === "sign-in" && !b && method === "GET") return ok(signInView(rt));
	if (a === "invites" && b && !c && method === "GET") {
		const invite = await rt.auth.peekInvite(b);
		if (!invite) throw new CrmError("INVALID_INVITE", "This invite is invalid or has expired", 400);
		return ok({ email: invite.email, role: ROLE_NAMES[invite.role] ?? "viewer" });
	}

	if (!ctx.principal) throw new CrmError("NOT_AUTHENTICATED", "Sign in first", 401);

	switch (a) {
		case "openapi.json":
			if (method === "GET") {
				need(ctx, "entries:read");
				return json(openApiDocument(rt, ctx.url.origin));
			}
			break;
		case "oauth":
			if (b === "authorize" && !c && (method === "GET" || method === "POST")) {
				return ok(await oauthConsent(rt, method, ctx.url, ctx.principal, () => readJson(request)));
			}
			break;
		case "mcp":
			// A tool call never reaches this again: tools name their own paths.
			if (!b && !ctx.via) return handleMcp(mcpHost(ctx), request, () => readText(request));
			break;
		case "app":
			if (method === "GET") return ok(app(ctx));
			break;
		case "account": {
			const response = await accountRoutes(rt, request, ctx.principal, parts);
			if (response) return response;
			break;
		}
		case "email":
			return emailRoutes(ctx);
		case "settings":
			if (method === "GET") {
				need(ctx, "entries:read");
				return ok(rt.settings());
			}
			if (method === "PATCH") {
				need(ctx, "settings:manage");
				return ok(rt.updateSettings(await readJson(request)));
			}
			break;
		case "dashboard":
			if (method === "GET") {
				need(ctx, "entries:read");
				return ok(rt.entries.dashboard());
			}
			break;
		case "search":
			if (method === "GET") {
				need(ctx, "entries:read");
				const collections = ctx.url.searchParams.get("collections")?.split(",").filter(Boolean);
				return ok({ items: rt.entries.search(ctx.url.searchParams.get("q") ?? "", { collections, limit: Number(ctx.url.searchParams.get("limit")) || 20 }) });
			}
			break;
		case "schema":
			return schemaRoutes(ctx);
		case "tools":
			return toolRoutes(ctx);
		case "entries":
			if (b) return entryRoutes(ctx);
			break;
		case "files":
			if (!b && method === "POST") return uploadRoute(ctx);
			break;
		case "users":
		case "invites":
		case "tokens":
			return peopleRoutes(ctx);
		case "plugins":
		case "events":
			return pluginRoutes(ctx);
		case "import":
			if (!b && method === "POST") {
				const principal = need(ctx, "entries:write");
				return ok(await rt.entries.import(await readJson(request), { createdBy: principal.user.id }), 201);
			}
			break;
		case "customers":
			if (b && c === "reindex" && method === "POST") {
				need(ctx, "schema:manage");
				return ok({ entries: await rt.entries.reindex(b) });
			}
			break;
	}
	throw notFound(ctx);
}

/** The body is the file itself, so it can go to storage without being held in memory. */
async function uploadRoute(ctx: Ctx): Promise<Response> {
	const principal = need(ctx, "entries:write");
	const { headers, body } = ctx.request;
	const length = headers.get("content-length");
	if (!length || !/^\d+$/.test(length)) throw new CrmError("LENGTH_REQUIRED", "Say how long the file is with Content-Length", 411);
	return ok(await ctx.rt.files.upload({ name: ctx.url.searchParams.get("name"), type: headers.get("content-type"), size: Number(length), body, createdBy: principal.user.id }), 201);
}

/** What plugins offer to assistants, for apps that work through the API. */
async function toolRoutes(ctx: Ctx): Promise<Response> {
	const { rt, request, parts } = ctx;
	const principal = need(ctx, "entries:read");
	const [, name, more] = parts;
	const tools = pluginTools(rt).filter((t) => can(principal, t.needs));
	if (!name && request.method === "GET") {
		return ok({ items: tools.map((t) => ({ name: t.name, description: t.description, effect: t.kind, inputSchema: t.input, outputSchema: t.output ?? null })) });
	}
	if (name && !more && request.method === "POST") {
		const tool = tools.find((t) => t.name === name);
		if (!tool) throw new CrmError("TOOL_NOT_FOUND", `No tool ${name}, or you may not use it`, 404);
		const result = await callTool(tool, await readJson(request), mcpHost(ctx));
		if (!result.success) throw new CrmError(result.error.code, result.error.message, result.status ?? 400, result.error.details);
		return ok(result.data);
	}
	throw notFound(ctx);
}

/** Tool calls run through this same router, so a tool can do what its caller could over HTTP, and nothing else. */
function mcpHost(ctx: Ctx): McpHost {
	const { rt } = ctx;
	const principal = ctx.principal!;
	return {
		rt,
		principal,
		async api(method, parts, { query = {}, body } = {}) {
			const url = new URL(API_BASE, ctx.url.origin);
			for (const [key, value] of Object.entries(query)) if (value !== undefined) url.searchParams.set(key, String(value));
			const request = new Request(url, { method, ...(body !== undefined && { body: JSON.stringify(body) }) });
			const response = await route({ rt, request, url, principal, parts, via: "mcp" }).catch((error: unknown) => toErrorResponse(rt, error));
			return response.json();
		},
		async pluginRoute(pluginId, name, input) {
			try {
				const request = { method: "POST", url: ctx.request.url, headers: { "user-agent": ctx.request.headers.get("user-agent") ?? "" } };
				return { success: true, data: await rt.plugins.invokeRoute(pluginId, name, { input, request, user: callerOf(principal) }, { public: false, principal }) };
			} catch (error) {
				const response = toErrorResponse(rt, error);
				return { ...(await response.json()), status: response.status };
			}
		},
	};
}

/** Everything the app needs to draw itself, in one request. */
function app(ctx: Ctx) {
	const { rt } = ctx;
	const active = rt.plugins.active();
	return {
		workspace: { name: rt.workspaceName() },
		access: rt.access,
		user: userView(ctx.principal!.user),
		settings: rt.settings(),
		email: { ready: rt.mailer.ready(), senders: rt.mailer.senders().map(({ id, email, name }) => ({ id, email, name })) },
		files: { ready: rt.files.ready(), maxBytes: MAX_FILE_BYTES },
		collections: rt.schema.list().map(collectionView),
		plugins: {
			pages: active.flatMap((p) => pagesOf(p.manifest)),
			widgets: active.flatMap((p) => widgetsOf(p.manifest)),
			panels: active.flatMap((p) => panelsOf(p.manifest).map((panel) => ({ ...panel, home: homeGroup(rt, p.manifest) }))),
			actions: active.flatMap((p) => actionsOf(p.manifest)),
			alerts: active.flatMap((p) => (p.manifest.admin.alerts ? [{ pluginId: p.manifest.id, collections: p.manifest.admin.alerts.collections }] : [])),
		},
	};
}

async function schemaRoutes(ctx: Ctx): Promise<Response> {
	const { rt, request, url } = ctx;
	const method = request.method;
	const [, b, c, d, e] = ctx.parts;
	if (!b && method === "GET") {
		need(ctx, "entries:read");
		return ok({ collections: rt.schema.list().map(collectionView) });
	}
	if (b !== "collections") throw notFound(ctx);
	if (c && !d && method === "GET") {
		need(ctx, "entries:read");
		const def = rt.schema.require(c);
		return ok({ ...collectionView(def), input: inputSchema(def, "create") });
	}
	need(ctx, "schema:manage");

	if (!c && method === "POST") {
		const body = await readJson(request);
		return ok(collectionView(rt.changeSchema(() => rt.schema.createCollection(body))), 201);
	}
	if (c === "order" && !d && method === "POST") {
		const { slugs } = await readJson(request);
		rt.changeSchema(() => rt.schema.reorderCollections(slugs));
		return ok({ collections: rt.schema.list().map(collectionView) });
	}
	if (c && !d) {
		if (method === "PATCH") {
			const { layout, ...rest } = await readJson(request);
			// A layout only changes how pages look: it is not a schema change.
			let def = layout === undefined ? rt.schema.require(c) : rt.schema.setLayout(c, layout);
			if (Object.keys(rest).length || layout === undefined) def = rt.changeSchema(() => rt.schema.updateCollection(c, rest));
			return ok(collectionView(def));
		}
		if (method === "DELETE") {
			const def = rt.schema.require(c);
			rt.schema.assertNotPluginOwned(def);
			const force = url.searchParams.get("force") === "1" || url.searchParams.get("force") === "true";
			if (!force && rt.entries.table(def).count() > 0) {
				throw new CrmError("COLLECTION_NOT_EMPTY", `${def.label} has entries; delete with force=1 to remove them too`, 409);
			}
			rt.changeSchema(() => rt.schema.deleteCollection(c));
			return ok({ deleted: true });
		}
	}
	if (c && d === "fields") {
		if (!e && method === "POST") {
			const body = await readJson(request);
			return ok(fieldView(rt.changeSchema(() => rt.schema.addField(c, body))), 201);
		}
		if (e === "order" && method === "POST") {
			const { slugs } = await readJson(request);
			rt.changeSchema(() => rt.schema.reorderFields(c, slugs));
			return ok(collectionView(rt.schema.require(c)));
		}
		if (e && method === "PATCH") {
			const body = await readJson(request);
			return ok(fieldView(rt.changeSchema(() => rt.schema.updateField(c, e, body))));
		}
		if (e && method === "DELETE") {
			rt.changeSchema(() => rt.schema.deleteField(c, e));
			return ok({ deleted: true });
		}
	}
	throw notFound(ctx);
}

async function entryRoutes(ctx: Ctx): Promise<Response> {
	const { rt, request, url } = ctx;
	const method = request.method;
	const [, collection, id, action, file] = ctx.parts as [string, string, string?, string?, string?];
	const scope = scopeOf(ctx);
	rt.schema.require(collection);

	if (!id) {
		if (method === "GET") {
			need(ctx, "entries:read");
			return ok(rt.entries.list(collection, listQuery(url)));
		}
		if (method === "POST") {
			const principal = need(ctx, "entries:write");
			const body = await readJson(request);
			return ok(await rt.entries.create(collection, { data: body.data, customerId: body.customerId }, scope, { createdBy: principal.user.id }), 201);
		}
	} else if (!action) {
		if (method === "GET") {
			need(ctx, "entries:read");
			return ok(await rt.entries.get(collection, id, { related: url.searchParams.get("include") === "related" }));
		}
		if (method === "PATCH") {
			need(ctx, "entries:write");
			const body = await readJson(request);
			return ok(await rt.entries.update(collection, id, { data: body.data, customerId: body.customerId, version: body.version }, scope));
		}
		if (method === "DELETE") {
			if (url.searchParams.get("permanent") === "1" || url.searchParams.get("permanent") === "true") {
				need(ctx, "entries:delete");
				await rt.entries.purge(collection, id, scope);
			} else {
				need(ctx, "entries:write");
				await rt.entries.trash(collection, id, scope);
			}
			return ok({ deleted: true });
		}
	} else if (action === "restore" && method === "POST") {
		need(ctx, "entries:write");
		return ok(await rt.entries.restore(collection, id));
	} else if (action === "files" && file && method === "GET") {
		need(ctx, "entries:read");
		const at = rt.entries.locate(collection, id);
		return fileResponse(await rt.files.open(collection, at.id, file), url.searchParams.get("inline") === "1");
	} else if (action === "alerts" && method === "GET") {
		need(ctx, "entries:read");
		return ok({ alerts: await entryAlerts(rt, collection, id, ctx.principal) });
	} else if (action === "timeline" && method === "GET") {
		need(ctx, "entries:read");
		return ok(await customerTimeline(rt, collection, id, url));
	}
	throw notFound(ctx);
}

const ALERT_TONES = new Set(["info", "success", "warning", "danger"]);

/**
 * Ask every active plugin that declared alerts for this collection, in
 * parallel. A plugin that fails or answers badly is logged and left out:
 * one broken plugin must not hide the others' warnings, or the page.
 */
async function entryAlerts(rt: WorkspaceRuntime, collection: string, id: string, principal: Principal | null) {
	const plugins = rt.plugins.active().filter((p) => p.manifest.admin.alerts?.collections.includes(collection));
	if (!plugins.length) return [];
	const { related: _related, ...entry } = await rt.entries.get(collection, id);
	const user = callerOf(principal);
	const answers = await Promise.allSettled(
		plugins.map((p) =>
			rt.plugins.invokeRoute(
				p.manifest.id,
				"admin",
				{ input: { type: "alerts_load" }, request: { method: "POST", url: "", headers: {} }, user, ui: { surface: "entry-alerts", extensionId: "alerts", entry } },
				{ public: false, principal },
			),
		),
	);
	const out: Array<{ pluginId: string; title: string; description: string | null; tone: string }> = [];
	answers.forEach((answer, i) => {
		const pluginId = plugins[i]!.manifest.id;
		if (answer.status === "rejected") {
			rt.log({ level: "warn", plugin: pluginId, message: "alerts failed", data: String(answer.reason) });
			return;
		}
		const alerts = isRecord(answer.value) ? answer.value.alerts : undefined;
		if (!Array.isArray(alerts)) return;
		for (const a of alerts.slice(0, 5)) {
			if (!isRecord(a) || typeof a.title !== "string" || !a.title.trim()) continue;
			out.push({
				pluginId,
				title: a.title.trim().slice(0, 120),
				description: typeof a.description === "string" && a.description.trim() ? a.description.trim().slice(0, 300) : null,
				tone: typeof a.tone === "string" && ALERT_TONES.has(a.tone) ? a.tone : "info",
			});
		}
	});
	const rank: Record<string, number> = { danger: 0, warning: 1, info: 2, success: 3 };
	return out.sort((a, b) => rank[a.tone]! - rank[b.tone]!);
}

/**
 * Everything a customer has, newest first, by each collection's timeline
 * date. No cursor: dates of different collections do not page together, and
 * one customer's records are few, so "more" asks again with a larger limit.
 */
async function customerTimeline(rt: WorkspaceRuntime, collection: string, id: string, url: URL) {
	const def = rt.schema.require(collection);
	if (def.scope !== "customer") throw new CrmError("NOT_FOUND", "Only customers have a timeline", 404);
	await rt.entries.get(collection, id);
	const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") ?? 30) || 30));
	const sources = rt.schema
		.list()
		.filter((c) => c.scope === "child")
		.map((c) => ({ c, field: timelineField(c) }))
		.filter((s): s is { c: CollectionDef; field: string } => !!s.field);
	const pages = await Promise.all(
		sources.map(async ({ c, field }) => {
			const page = await rt.entries.list(c.slug, { customerId: id, sort: field, order: "desc", limit });
			const dated = page.items.filter((e) => typeof e.data[field] === "string" && e.data[field]);
			return { total: page.total, items: dated.map((entry) => ({ at: String(entry.data[field]), field, entry })) };
		}),
	);
	const all = pages.flatMap((p) => p.items).sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
	return { items: all.slice(0, limit), more: all.length > limit || pages.some((p) => p.total > limit) };
}

async function peopleRoutes(ctx: Ctx): Promise<Response> {
	const { rt, request, url } = ctx;
	const method = request.method;
	const [a, b, c] = ctx.parts;
	const principal = need(ctx, "users:manage");

	if (a === "users") {
		if (!b && method === "GET") return ok({ items: rt.auth.list({ limit: 100, search: url.searchParams.get("q") ?? undefined }).items.map(userView) });
		if (b && !c && method === "PATCH") {
			const body = await readJson(request);
			if (body.name !== undefined || body.role !== undefined) rt.auth.update(b, { name: body.name, role: body.role }, principal.user.id);
			if (typeof body.disabled === "boolean") {
				rt.auth.setDisabled(b, body.disabled, principal.user.id);
				// Every request checks the person too; this keeps old sessions from working again once they are enabled.
				if (body.disabled) await rt.endSessions(b);
			}
			const user = rt.auth.get(b);
			if (!user) throw new CrmError("NOT_FOUND", "No such user", 404);
			return ok(userView(user));
		}
		if (b && c === "sign-in-link" && method === "POST") {
			const user = rt.auth.get(b);
			if (!user) throw new CrmError("NOT_FOUND", "No such user", 404);
			return ok({ url: await rt.people.linkFor(user, url.origin, principal.user.id) }, 201);
		}
	}
	if (a === "invites" && !b && method === "POST") {
		const body = await readJson(request);
		const invite = await rt.auth.invite({ email: body.email, role: body.role }, principal.user.id);
		const peek = await rt.auth.peekInvite(invite.secret);
		const link = `${url.origin}/login?invite=${encodeURIComponent(invite.secret)}`;
		const emailed = await rt.people.sendInvite(invite.email, principal.user, link);
		return ok({ url: link, email: invite.email, role: ROLE_NAMES[peek?.role ?? 0] ?? "viewer", emailed }, 201);
	}
	if (a === "tokens") {
		if (!b && method === "GET") return ok({ items: rt.auth.listTokens().map(tokenView) });
		if (!b && method === "POST") {
			const created = await rt.auth.createToken(principal.user.id, await readJson(request));
			return ok({ token: created.token, info: tokenView(created.info) }, 201);
		}
		if (b && method === "DELETE") {
			if (!rt.auth.revokeToken(b)) throw new CrmError("NOT_FOUND", "No such token", 404);
			return ok({ deleted: true });
		}
	}
	throw notFound(ctx);
}

/** Who the workspace's email is from, and sending one to a customer. */
async function emailRoutes(ctx: Ctx): Promise<Response> {
	const { rt, request } = ctx;
	const { mailer } = rt;
	const method = request.method;
	const [, b, c] = ctx.parts;

	if (b === "messages" && !c && method === "POST") {
		const { user } = need(ctx, "entries:write");
		const body = await readJson(request);
		const customerId = String(body.customerId ?? "");
		const customers = rt.schema.list().find((d) => d.scope === "customer")!;
		await rt.entries.get(customers.slug, customerId);
		// Answers go to whoever wrote, unless the address says where it wants them.
		const from = mailer.senders().find((s) => (body.sender ? s.id === body.sender : s.isDefault));
		if (body.sender && !from) throw new CrmError("NOT_FOUND", "No such sender", 404);
		await mailer.send(
			{ to: String(body.to ?? "").trim(), subject: String(body.subject ?? ""), text: String(body.text ?? ""), from: body.sender ? from?.email : undefined, replyTo: from?.replyTo ?? user.email, customerId },
			scopeOf(ctx),
		);
		return ok({ ok: true }, 201);
	}

	const { user } = need(ctx, "email:manage");
	if (!b && method === "GET") return ok(mailer.overview());
	if (!b && method === "PATCH") {
		mailer.update(await readJson(request));
		return ok(mailer.overview());
	}
	if (b === "senders") {
		if (!c && method === "POST") return ok(mailer.addSender(await readJson(request)), 201);
		if (c && method === "PATCH") return ok(mailer.updateSender(c, await readJson(request)));
		if (c && method === "DELETE") {
			mailer.removeSender(c);
			return ok({ deleted: true });
		}
	}
	// Only to yourself, so it can't be used to write to strangers.
	if (b === "test" && !c && method === "POST") {
		const body = await readJson(request);
		await mailer.sendTest(testEmail(user.email, rt.workspaceName()), body.sender ? String(body.sender) : null);
		return ok({ to: user.email });
	}
	throw notFound(ctx);
}

async function pluginRoutes(ctx: Ctx): Promise<Response> {
	const { rt, request, url } = ctx;
	const method = request.method;
	const [a, b, c, d] = ctx.parts;
	need(ctx, "plugins:manage");

	if (a === "events") {
		if (!b && method === "GET") {
			return ok({
				items: rt.outbox.list({
					status: url.searchParams.get("status") ?? undefined,
					pluginId: url.searchParams.get("plugin") ?? undefined,
					limit: Number(url.searchParams.get("limit")) || 100,
				}),
			});
		}
		if (b && c && d === "retry" && method === "POST") {
			if (!rt.outbox.retry(c, b)) throw new CrmError("NOT_FOUND", "No failed delivery to retry", 404);
			return ok({ ok: true });
		}
		throw notFound(ctx);
	}

	if (!b && method === "GET") {
		const installed = rt.plugins.installed();
		const ids = new Set(installed.map((p) => p.manifest.id));
		return ok({
			installed: installed.map((p) => pluginView(rt, p)),
			available: rt.plugins
				.catalog()
				.filter((p) => !ids.has(p.manifest.id))
				.map(({ manifest: m, kind }) => ({
					id: m.id,
					name: m.name,
					version: m.version,
					description: m.description ?? null,
					author: m.author ?? null,
					sandboxed: kind === "sandboxed",
					capabilities: m.capabilities,
					access: accessOf(m),
				})),
		});
	}
	if (!b && method === "POST") {
		const body = await readJson(request);
		const accept = Array.isArray(body.accept) ? body.accept.map(String) : [];
		const plugin = await rt.plugins.install(typeof body.id === "string" ? { id: body.id } : { manifest: body.manifest, code: String(body.code ?? "") }, accept);
		return ok(pluginView(rt, plugin), 201);
	}
	if (b && !c && method === "DELETE") {
		await rt.plugins.uninstall(b);
		return ok({ deleted: true });
	}
	if (b && (c === "enable" || c === "disable") && method === "POST") {
		return ok(pluginView(rt, await rt.plugins.setStatus(b, c === "enable" ? "active" : "inactive")));
	}
	if (b && c === "settings") {
		const plugin = rt.plugins.require(b);
		if (method === "GET") return ok(await pluginSettings(rt, plugin));
		if (method === "PATCH") {
			const body = await readJson(request);
			const values = isRecord(body.values) ? body.values : {};
			const settings = rt.plugins.settingsFor(plugin);
			for (const [key, value] of Object.entries(values)) {
				const field = plugin.manifest.settings[key];
				if (!field) continue;
				// The app never sees a secret, so an empty one means "unchanged".
				if (field.type === "secret" && (value === "" || value === null || value === undefined)) continue;
				await settings.set(key, value);
			}
			return ok(await pluginSettings(rt, plugin));
		}
	}
	throw notFound(ctx);
}

async function pluginSettings(rt: WorkspaceRuntime, plugin: InstalledPlugin) {
	return { fields: plugin.manifest.settings, ...(await rt.plugins.settingsFor(plugin).overview()) };
}

const PUBLIC_CORS = {
	"access-control-allow-origin": "*",
	"access-control-allow-methods": "GET, POST, OPTIONS",
	"access-control-allow-headers": "content-type",
	"access-control-max-age": "86400",
};

/**
 * An `admin` call from an entry's panel (`panel`) or action (`type:
 * "entry_action"`): check the plugin declared it for that collection, load
 * the entry as the caller, and hand both to the plugin. Whatever the app
 * says about the entry beyond its collection and id is dropped.
 */
async function entryUi(rt: WorkspaceRuntime, manifest: PluginManifest, raw: unknown, principal: Principal | null): Promise<{ input: unknown; ui: EntryUi | null }> {
	if (!isRecord(raw)) return { input: raw, ui: null };
	const { entry: ref, ui: _claimed, ...input } = raw;
	const isAction = input.type === "entry_action";
	const panelId = typeof input.panel === "string" ? input.panel : null;
	if (!isAction && !panelId) return { input, ui: null };
	if (!isRecord(ref) || typeof ref.collection !== "string" || typeof ref.id !== "string") {
		throw new CrmError("VALIDATION_ERROR", "entry needs a collection and an id", 400);
	}
	const declared = isAction
		? (manifest.admin.actions ?? []).find((a) => a.id === input.action)
		: (manifest.admin.panels ?? []).find((p) => p.id === panelId);
	if (!declared || !declared.collections.includes(ref.collection)) {
		throw new CrmError("NOT_FOUND", `${manifest.id} has no ${isAction ? "action" : "panel"} for ${ref.collection}`, 404);
	}
	// A panel only loads for a reader: its buttons and forms make the plugin act.
	if (input.type !== "panel_load" && !can(principal, "entries:write")) throw new CrmError("FORBIDDEN", "This needs entries:write", 403);
	const { related: _related, ...entry } = await rt.entries.get(ref.collection, ref.id);
	return { input, ui: { surface: isAction ? "entry-action" : "entry-panel", extensionId: declared.id, entry } };
}

/** /api/plugins/<id>/routes/<route>: Block Kit pages at `admin`, the plugin's own routes otherwise. */
async function pluginRoute(rt: WorkspaceRuntime, request: Request, url: URL, parts: string[]): Promise<Response> {
	const pluginId = parts[1]!;
	const routeName = parts.slice(3).join("/");
	const plugin = rt.plugins.get(pluginId);
	const isPublic = plugin?.manifest.routes.find((r) => r.name === routeName)?.public === true;
	const respond = (response: Response) => {
		if (isPublic) for (const [k, v] of Object.entries(PUBLIC_CORS)) response.headers.set(k, v);
		return response;
	};
	try {
		if (isPublic && request.method === "OPTIONS") return respond(new Response(null, { status: 204 }));
		let principal: Principal | null = null;
		if (isPublic) {
			if (!rt.limiter.allow(`plugin:${pluginId}:${networkOf(request.headers.get("cf-connecting-ip") ?? "")}`)) throw new CrmError("RATE_LIMITED", "Too many requests. Wait a minute.", 429);
		} else {
			const auth = await authenticate(rt, request);
			principal = auth.principal;
			if (!principal) throw new CrmError("NOT_AUTHENTICATED", "Sign in first", 401);
			// GET too: a plugin's route may write whatever the method, and a link carries the cookie.
			if (auth.viaCookie && request.headers.get(CSRF_HEADER) !== "1") {
				return errorResponse("CSRF_REJECTED", "Missing X-CRM-Request header", 403);
			}
		}
		let input: unknown = null;
		if (request.method === "GET") input = Object.fromEntries(url.searchParams);
		else if (request.method === "POST") input = await readInput(request, isPublic ? MAX_PUBLIC_BYTES : MAX_BODY_BYTES);
		else throw new CrmError("METHOD_NOT_ALLOWED", "Use GET or POST", 405);
		let ui: EntryUi | null = null;
		if (routeName === "admin" && plugin) ({ input, ui } = await entryUi(rt, plugin.manifest, input, principal));

		let result = await rt.plugins.invokeRoute(
			pluginId,
			routeName,
			{
				input,
				request: { method: request.method, url: request.url, headers: { "user-agent": request.headers.get("user-agent") ?? "" } },
				user: callerOf(principal),
				ui,
			},
			{ public: isPublic, principal },
		);
		if (routeName === "admin") {
			// An action may answer with only a toast, refresh or navigate.
			if (ui?.surface === "entry-action") result = { blocks: [], ...(isRecord(result) ? result : {}) };
			// The app renders whatever comes back; refuse anything outside Block Kit.
			const check = validateBlockResponse(result, { pluginPagePaths: (plugin?.manifest.admin.pages ?? []).map((p) => p.path) });
			if (!check.valid) {
				rt.log({ level: "warn", plugin: pluginId, message: "Invalid admin blocks", data: check.errors.slice(0, 5) });
				throw new CrmError("INVALID_BLOCKS", `Plugin ${pluginId} returned invalid blocks`, 502, { errors: check.errors.slice(0, 5) });
			}
		}
		return respond(ok(result));
	} catch (error) {
		return respond(toErrorResponse(rt, error));
	}
}
