# the-crm HTTP API

A deployment is one business, at its own address, such as `https://crm.example.com`. The app is served from `/`, sign-in from `/login`, and the API from `/api`.

## Conventions

- JSON in and out. Every response is `{ "success": true, "data": … }` or `{ "success": false, "error": { "code", "message", "details"? } }`.
- Validation errors are `400 VALIDATION_ERROR` with `details.issues: [{ path, message }]`, where `path` is a field slug.
- Auth: `Authorization: Bearer crm_…` (API tokens), or the session cookie set by [signing in](#signing-in). Cookie-authenticated writes must send `X-CRM-Request: 1`.
- Lists return `{ items, total, nextCursor? }`. Pass `cursor` back for the next page; `limit` is 1–100, default 50.
- Times are ISO 8601 UTC strings. `date` fields are `YYYY-MM-DD`.

- `GET /api/openapi.json` describes all of this to tools; see [OpenAPI](#openapi). AI assistants use [`/api/mcp`](#ai-assistants-mcp), and apps a person lets in use [`/api/connect`](#apps-with-oauth).

## Roles and token scopes

| Role | Level | Can |
| --- | --- | --- |
| `viewer` | 10 | read entries |
| `member` | 30 | + create, edit, trash and restore entries |
| `manager` | 40 | + delete entries permanently |
| `admin` | 50 | + schema, settings, users, tokens, plugins |

A token acts as its user, limited by its scopes: `read` (read entries), `write` (read and write entries), `schema` (also collections, fields and the general settings, for admins), `admin` (everything the user can do). Each includes the ones before it. Email, people, tokens and plugins need `admin`.

## Schema

A **collection** holds entries. Its `scope` says where they live:

- `customer`: only `customers`. Each entry is a customer, a person or a company, with its own database.
- `child`: entries that belong to one customer (contacts, contracts, subscriptions, invoices, notes). Every entry has a `customerId`.
- `global`: workspace-wide entries, like plans.

```ts
interface Collection {
	slug: string;                 // [a-z][a-z0-9_]*
	label: string;                // plural, "Contracts"
	labelSingular: string;        // "Contract"
	description: string | null;
	icon: string | null;          // a Phosphor icon name, e.g. "FileText"
	scope: "customer" | "child" | "global";
	group: string | null;         // groups collections in the sidebar, e.g. "Billing"
	titleField: string | null;    // field shown as the entry's title
	listColumns: string[];        // fields shown as columns in lists
	system: boolean;              // shipped by the-crm: can be edited, not deleted
	plugin: string | null;        // the plugin that brought it: not deleted while that plugin is installed
	sortOrder: number;
	layout: CollectionLayout;     // how entry pages read; not a schema change
	fields: Field[];
}

interface CollectionLayout {
	highlights: string[];         // up to 6 fields shown large at the top of an entry's page
	panels: Array<{ key: string; place: string }>; // plugin panels ("pluginId/panelId") in order: "hidden", or on the customer page "overview" or a tab (a group)
	timelineField: string | null; // date that places entries on their customer's timeline; when unset, the first indexed date field; null: not on it
	timeline?: TimelineSource[];  // what the timeline on an entry's page is made of. Absent: customers show everything they own, by each collection's timelineField, and other collections have no timeline
}

interface TimelineSource {        // up to 30, one per collection
	collection: string;           // whose entries show
	path: string[];               // 1 or 2 steps from the entry to the page: reference fields, or "customerId" for the customer an entry belongs to
	date: string;                 // the date field that places an entry
	fallback: string | null;      // the date field to use while that one is empty
}

interface Field {
	slug: string;
	label: string;
	type: "text" | "longText" | "email" | "phone" | "url" | "number" | "money" | "integer" | "boolean"
		| "date" | "datetime" | "select" | "multiSelect" | "reference" | "json" | "file";
	required: boolean;
	unique: boolean;              // no two entries of the collection share a value
	indexed: boolean;             // can be filtered and sorted on in lists
	searchable: boolean;          // part of full-text search
	defaultValue: unknown;
	options: string[] | null;     // select / multiSelect choices
	target: string | null;        // reference: the collection it points at
	min: number | null; max: number | null;   // number / money / integer bounds; text length bounds
	description: string | null;   // help text shown under the input
	system: boolean;
	plugin: string | null;        // the plugin that brought it
	sortOrder: number;
}
```

| Method | Path | Body | Returns |
| --- | --- | --- | --- |
| GET | `/api/schema` | | `{ collections: Collection[] }` |
| GET | `/api/schema/collections/:slug` | | `Collection & { input }`, where `input` is a JSON Schema of what its entries take |
| POST | `/api/schema/collections` | `{ slug, label, labelSingular, scope?, description?, icon?, group? }` | `Collection` (scope defaults to `child`; no double underscores in `slug`) |
| PATCH | `/api/schema/collections/:slug` | any of `label, labelSingular, description, icon, group, titleField, listColumns, layout` | `Collection`. `layout` replaces the whole layout, except that a `timeline` left out stays (`null` goes back to the default), and leaves the schema version, and so every customer's database, alone |
| DELETE | `/api/schema/collections/:slug` | `?force=1` to delete a collection that has entries | `{ deleted: true }`; 409 `PLUGIN_OWNED` while a plugin that brought it, or added fields to it, is installed |
| POST | `/api/schema/collections/order` | `{ slugs: string[] }` | `{ collections }` |
| POST | `/api/schema/collections/:slug/fields` | `Field` without `system`/`sortOrder` | `Field`; 400 `TOO_MANY_FIELDS` past 93 in a collection |
| PATCH | `/api/schema/collections/:slug/fields/:field` | any of `label, required, unique, indexed, searchable, defaultValue, options, min, max, description` | `Field`. A field's type cannot change, except `number` to `money` and back, which share a column |
| DELETE | `/api/schema/collections/:slug/fields/:field` | | `{ deleted: true }`; 409 `PLUGIN_OWNED` for a plugin's field |
| POST | `/api/schema/collections/:slug/fields/order` | `{ slugs: string[] }` | `Collection` |

## OpenAPI

| Method | Path | Returns |
| --- | --- | --- |
| GET | `/api/openapi.json` | an OpenAPI 3.1 document, without the usual envelope. Needs `entries:read` |

It is this workspace's own: every collection has its own paths and schemas, with its real fields (`invoices_Create`, `invoices_Update`, `invoices_Entry`), and so have the routes of the plugins that are on. `info.version` is the schema's version, so it grows when a collection or field changes.

## Entries

```ts
interface Entry {
	id: string;                   // ULID
	collection: string;
	customerId: string | null;    // for customers, its own id; null for global collections
	title: string;                // value of the collection's titleField, or the id
	data: Record<string, unknown>;   // one key per field
	version: number;              // increases on every save
	createdBy: string | null;     // user id; null when created by a plugin or the system
	createdAt: string;
	updatedAt: string;
	deletedAt: string | null;     // set while in the trash
}

interface EntryRef { id: string; collection: string; customerId: string | null; title: string; updatedAt: string }
```

| Method | Path | Body / query | Returns |
| --- | --- | --- | --- |
| GET | `/api/entries/:collection` | `customer`, `q` (full text), `filter` (JSON, see below), `sort` (field slug, `createdAt` or `updatedAt`), `order` (`asc`/`desc`), `limit`, `cursor`, `trash=1` | `{ items: Entry[], total, nextCursor? }` |
| POST | `/api/entries/:collection` | `{ data, customerId? }` (`customerId` required for `child` collections) | `Entry`, 201 |
| GET | `/api/entries/:collection/:id` | `include=related` | `Entry`, with `related` when asked |
| PATCH | `/api/entries/:collection/:id` | `{ data?, customerId?, version? }` | `Entry`. With `version`, fails `409 CONFLICT` if the entry changed since. A new `customerId` moves a child entry to another customer. |
| DELETE | `/api/entries/:collection/:id` | `?permanent=1` to delete for good (customers: with everything they own) | `{ deleted: true }`; without `permanent` the entry goes to the trash |
| POST | `/api/entries/:collection/:id/restore` | | `Entry` |
| GET | `/api/entries/:collection/:id/files/:file` | `inline=1` to show it in the browser | the bytes of a file one of its `file` fields holds; see [Files](#files) |
| GET | `/api/entries/:collection/:id/alerts` | | `{ alerts: Array<{ pluginId, title, description: string \| null, tone: "danger" \| "warning" \| "info" \| "success" }> }`, most urgent first: what plugins say an agent should know first |
| GET | `/api/entries/:collection/:id/timeline` | `limit` (1–100, default 30) | customers, and collections with a `layout.timeline`; 404 for others: `{ items: Array<{ at, field, entry: Entry }>, more: boolean, undated: { items: Entry[], total: number } }`, what leads to the entry, newest first. `field` is the date that placed it. `undated` is what has none of its dates yet, always empty on the default timeline. No cursor: ask again with a larger `limit` |

`filter` is a JSON object of conditions on indexed fields, ANDed: `{"state":"issued"}`, `{"state":{"in":["issued","overdue"]}}`, `{"total":{"gte":100}}`, `{"end_date":{"lte":"2027-01-31"}}`, `{"phone":null}`.

`include=related` adds, for a customer, the first page of each child collection: `related: { [collection]: { items: Entry[], total } }`; for a child entry, its customer: `related: { customers: { items: [Entry], total: 1 } }`.

## Files

A `file` field holds a list of up to 20 files, `Array<{ id, name, size, type }>`. Upload each one first, then save the entry with its id:

| Method | Path | Body / query | Returns |
| --- | --- | --- | --- |
| POST | `/api/files` | the file itself, with its `Content-Type` and `Content-Length`; `name` | `{ id, name, size, type }`, 201. At most 50 MB (413 `PAYLOAD_TOO_LARGE`); 411 without a length; 503 `FILES_OFF` when the deployment has no bucket |

```sh
curl -X POST "https://crm.example.com/api/files?name=contract.pdf" -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/pdf" --data-binary @contract.pdf
curl -X PATCH https://crm.example.com/api/entries/contracts/$ID -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d '{"data":{"files":[{"id":"…"}]}}'
```

- Saving a `file` field replaces its list: send the files to keep along with the new ones. A list may hold ids or whole objects; only the `id` counts, the rest comes from the upload.
- A file belongs to one entry. One that no entry is saved with within a day is deleted, and so is one taken off its entry, or whose entry, customer, field or collection is deleted for good. The trash keeps files, but they can't be read until the entry is restored.
- A file is read through its entry, by whoever may read entries; there are no public links. With `inline=1`, PDFs and PNG, JPEG, GIF, WebP and AVIF images open in the browser; everything else is a download.
- A `file` field can't be `unique`, `indexed`, a title or have a default. With `searchable`, search finds its files by name, not by what is in them.
- Import doesn't take files: add them to the entries afterwards.

## Import

`POST /api/import` brings in customers with everything they own, for moving from another system: up to 200 customers and 5,000 entries a call.

```json
{ "customers": [
  { "data": { "name": "Globex", "kind": "company" },
    "related": { "contacts": [{ "data": { "name": "Hank" } }], "invoices": [{ "data": { "number": "INV-1", "total": 29 } }] } }
] }
```

Every entry is validated as on create; one invalid entry rejects the whole call before anything is written, with issue paths like `customers.1.related.invoices.0.data.state`. Each customer is written to its database in one transaction. No hooks run: imported data happened elsewhere. Returns `{ customers, entries, ids }`, 201, with `ids` in the order sent.

## Search, dashboard

| Method | Path | Returns |
| --- | --- | --- |
| GET | `/api/search?q=&collections=a,b&limit=` | `{ items: Array<EntryRef & { snippet: string }> }`; snippets mark matches with `<mark>` and escape everything else |
| GET | `/api/dashboard` | `{ counts: Record<collection, number>, recent: EntryRef[] }` |

## Setting up

A new deployment sends everyone to `/setup`. Until it is done, everything else answers 503 `NOT_SET_UP`.

| Method | Path | Body | Returns |
| --- | --- | --- | --- |
| GET | `/api/setup` | | `{ done: boolean, access: boolean, email: string \| null, templates: { id, label, description }[] }` |
| POST | `/api/setup` | `{ name, email, ownerName, template? }` | `{ key }`, 201: signs the first admin in, within 5 minutes |

Behind Cloudflare Access, `email` is the address Access proved: it is the first admin's, whatever the body says, and `key` is null because they are already signed in. Without one, setting up is 403 `ACCESS_REQUIRED`.

Whoever gets there first is the first admin. Setting up twice is 409 `ALREADY_SET_UP`.

## Signing in

[Better Auth](https://better-auth.com) serves `/api/auth`, for browsers: use its client, or call it as below. Its answers have no envelope; errors are `{ code, message }`. A session lasts 30 days from its last use.

- `POST /api/auth/enter` `{ key, name? }`: signs in with an invite's token, the key in a link an admin handed over, or an API token with the `admin` scope. An invite makes the person, called `name`.
- `POST /api/auth/sign-in/magic-link` `{ email, callbackURL, errorCallbackURL }`: emails a link that works once, for 15 minutes. Answers the same whoever the address belongs to, and sends at most 3 a minute and 20 a day to each. The link opens `/login`, which asks for a click before it calls `GET /api/auth/magic-link/verify`.
- `GET /api/auth/passkey/generate-authenticate-options`, then `POST /api/auth/passkey/verify-authentication`: signs in with a passkey. Passkeys belong to the CRM's exact address, and browsers only offer them on `https` or `localhost`.
- `POST /api/auth/sign-in/social` `{ provider, callbackURL, errorCallbackURL }`: answers `{ url }`, where to send the browser. The provider sends it back to `/api/auth/callback/<provider>`.
- `POST /api/auth/sign-out`.
- Signed in: `/api/auth/passkey/generate-register-options`, `verify-registration`, `list-user-passkeys` and `delete-passkey` for one's passkeys; `/api/auth/list-accounts`, `link-social` and `unlink-account` for one's linked accounts.

Nobody signs up. A sign-in opens the account of the person with that email, or of somebody invited with it. A provider's email counts only when the provider vouches for it; an account with any other address can be linked from the account page first. A browser that comes back without getting in lands on `/login?error=<code>`: `NO_ACCOUNT`, `EMAIL_NOT_VERIFIED`, `ACCOUNT_DISABLED`, `INVALID_TOKEN`, or one of Better Auth's own.

**Behind Cloudflare Access** (`ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` set) none of this is there: `/api/auth` answers 404 `SIGN_IN_WITH_ACCESS`, and so does making a sign-in link, with 409. The `Cf-Access-Jwt-Assertion` header Access adds to each request names the person, in place of a session cookie; writes still need `X-CRM-Request`. A person with a pending invite joins on their first visit. `/login` sends whoever may come in on to `redirect`, and anybody else gets `?error=`: `ACCESS_REQUIRED` (no valid token from Access), `NO_ACCOUNT` or `ACCOUNT_DISABLED`. API tokens work as always, once Access lets the request through.

| Method | Path | Body | Returns |
| --- | --- | --- | --- |
| GET | `/api/sign-in` | | `{ workspace, link: boolean, providers: { id, label }[], access: boolean }`: the ways to sign in here, no session needed |
| GET | `/api/invites/:token` | | `{ email, role }`, no session needed |

## The app

| Method | Path | Body | Returns |
| --- | --- | --- | --- |
| GET | `/api/app` | | `{ workspace: { name }, access: boolean, user: User, settings: Settings, email: { ready: boolean, senders: { id, email, name }[] }, files: { ready: boolean, maxBytes: number }, collections: Collection[], plugins: { pages: PluginPage[], widgets: PluginWidget[], panels: PluginPanel[], actions: PluginAction[], alerts: Array<{ pluginId, collections: string[] }> } }` |
| GET / PATCH | `/api/settings` | `{ name?, timezone?, currency?, locale?, dateFormat? }` (`locale`: a BCP 47 tag such as `pt-PT`) (`dateFormat`: `DD/MM/YYYY`, `MM/DD/YYYY`, `YYYY-MM-DD`, `DD.MM.YYYY` or `DD-MM-YYYY`) | `Settings` |

```ts
interface User { id: string; email: string; name: string | null; role: "viewer" | "member" | "manager" | "admin"; disabled: boolean; createdAt: string; lastLoginAt: string | null }
interface Settings { name: string; timezone: string; currency: string; locale: string; dateFormat: string }
```

`money` fields hold an amount in the workspace's `currency`; the app writes amounts, numbers and month names in its `locale`. Plugins get both as `ctx.workspace = { name, currency, locale, timezone }`.

```ts
interface PluginPage { pluginId: string; path: string; label: string; icon: string | null }
interface PluginWidget { pluginId: string; id: string; title: string; size: "third" | "half" | "full" }
```

## Your account

Browser sessions only: a token is refused with 403.

| Method | Path | Body | Returns |
| --- | --- | --- | --- |
| GET | `/api/account` | | `{ user: User, providers: { id, label }[] }`: you, and the accounts from elsewhere you can link |
| PATCH | `/api/account` | `{ name }` | `User` |

## People and access (admin)

| Method | Path | Body | Returns |
| --- | --- | --- | --- |
| GET | `/api/users` | | `{ items: User[] }` |
| PATCH | `/api/users/:id` | `{ name?, role?, disabled? }` | `User` |
| POST | `/api/users/:id/sign-in-link` | | `{ url }`, 201: hand it to somebody who can't get in; works once, for a day |
| POST | `/api/invites` | `{ email, role }` | `{ url, email, role, emailed }`: when `emailed` is false, send the URL to the person yourself. Replaces any earlier invite of that address; those of an admin who is disabled or demoted stop working, as do their sign-in links |
| GET | `/api/tokens` | | `{ items: Token[] }` |
| POST | `/api/tokens` | `{ name, scopes, expiresAt? }` | `{ token, info: Token }`: the token is shown once |
| DELETE | `/api/tokens/:id` | | `{ deleted: true }` |

```ts
interface Token { id: string; name: string; prefix: string; scopes: ("read" | "write" | "schema" | "admin")[]; connection: boolean; userId: string; createdAt: string; expiresAt: string | null; lastUsedAt: string | null }
```

## Email

| Method | Path | Body | Returns |
| --- | --- | --- | --- |
| POST | `/api/email/messages` | `{ customerId, to, subject, text, sender? }` | `{ ok: true }`, 201; needs `entries:write`. Logged on the customer as a note |
| GET | `/api/email` | | `EmailSettings` (this and the rest: admin) |
| PATCH | `/api/email` | `{ provider?, plugins?: Record<pluginId, senderId[]> }` (`provider: null` picks by itself) | `EmailSettings` |
| POST | `/api/email/senders` | `{ email, name?, replyTo? }` | `Sender`, 201 |
| PATCH | `/api/email/senders/:id` | `{ name?, replyTo?, isDefault?: true }` | `Sender` |
| DELETE | `/api/email/senders/:id` | | `{ deleted: true }` |
| POST | `/api/email/test` | `{ sender? }` | `{ to }`: sends a test to you, and only you |

```ts
interface Sender { id: string; email: string; name: string; replyTo: string | null; isDefault: boolean }
interface EmailSettings { ready: boolean; provider: string | null; providers: { id: string; label: string; builtin: boolean }[]; from: { email: string; name: string } | null; senders: Sender[]; plugins: { id: string; name: string; senders: string[] }[] }
```

**What sends it.** Cloudflare Email (`provider: "cloudflare"`), when the deployment has the binding, or a plugin with an `email:deliver` hook, such as Resend. An installed one is used unless `provider` says otherwise. 503 `EMAIL_NOT_CONFIGURED` when there is nothing to send with, 502 `EMAIL_FAILED` when it is refused, and 409 `SENDER_NOT_READY` when Cloudflare Email does not have the address's domain set up yet.

**Who it is from.** The workspace's senders; the default one unless something else is said, or the deployment's `EMAIL_FROM` when there are none. An admin can add any address; Cloudflare Email only sends from domains set up for it in the deployment's account.

**Plugins** with `email:send` call `ctx.email.send(message)`. An admin chooses the senders each may use; `ctx.email.senders()` lists them, `message.from` picks one, and the first is used without it. A plugin that was given none sends from the workspace's default. Anything else is 403 `SENDER_NOT_ALLOWED`, and an `email:beforeSend` hook can't change who an email is from.

**Sign-in links and invites** skip every email hook, and leave through Cloudflare Email whenever it has an address to send from, whatever `provider` says. Without it they go through the `email:deliver` plugin, which can then read them: only install one you trust with your accounts.

## AI assistants (MCP)

`POST /api/mcp` is a [Model Context Protocol](https://modelcontextprotocol.io) server (Streamable HTTP, without sessions), for Claude, ChatGPT and other assistants. Give the assistant the URL: it finds the rest by itself, registers, and sends the person to the app to approve it. A client that cannot do that takes a token instead, as `Authorization: Bearer crm_…`.

An assistant sees **one tool, `codemode`**, which runs the JavaScript it writes ([Code Mode](https://developers.cloudflare.com/agents/tools/codemode/)). Its description stays under 5,000 characters however many collections and plugins there are; the code finds the rest itself:

```js
await codemode.search("overdue invoices");        // { results: [{ path, effect, description }], total }: functions and collections
await codemode.describe("crm.entries_list");      // TypeScript types of what it takes and answers
await codemode.describe("collection.invoices");   // the collection's fields, and which can be filtered
const { items } = await crm.entries_list({ collection: "invoices", filter: { state: "overdue" } });
return items.map((i) => i.title);
```

The code runs in a new Worker Loader isolate each time: no network, no bindings, nothing in reach but `crm` and `codemode`. A run may make 200 calls and take 30 seconds (1 second of CPU); its answer is cut at 40,000 characters. A refusal throws an `Error` whose message starts with the API's code. What was changed before an error stays changed, and the answer lists it. Nothing the code does after its answer was given counts.

Each function runs through the API's own router as the token's user, so permissions, validation and hooks are the same. The code only has the functions its token can use:

| Token | Functions of `crm` |
| --- | --- |
| `read` | `schema_get`, `search`, `entries_list`, `entries_get`, `entries_alerts`, `customer_timeline`, `dashboard`, `settings_get` |
| `write` | + `entries_create`, `entries_update`, `entries_trash`, `entries_restore`, and `entries_delete` for managers |
| `schema` | + `collection_*`, `field_*`, `settings_update` |
| `admin` | + `users_list`, `plugins_list`, `plugin_*` |

Tokens and invites have no functions on purpose: an assistant cannot hand out access. The tool is marked read-only for a `read` connection. For any other it is marked destructive, because the code might delete, so clients ask a person before each run; they see the code, not each change. For a decision on every change, use [`/api/connect`](#apps-with-oauth). A deployment without the `LOADER` binding has nowhere to run code, and lists these functions as separate tools. Changes carry `via: "mcp"` in their hooks' `origin`, and the audit log shows them as made by the person's assistant.

**Connecting (OAuth 2.1).** What an assistant uses, in order:

1. A 401 from `/api/mcp` names `/.well-known/oauth-protected-resource/api/mcp` (RFC 9728), which names the CRM itself as the authorization server: `/.well-known/oauth-authorization-server` (RFC 8414).
2. `POST /api/oauth/register`: dynamic client registration (RFC 7591), open to anyone, 10 a minute per address (per /64 for IPv6). Clients are public (`token_endpoint_auth_method: "none"`). Redirect addresses are `https`, `http` on the person's own computer (any port), or the links of Cursor, VS Code and Windsurf. Clients nobody approves are forgotten after a day.
3. `/oauth/authorize`: the app's page. The signed-in person picks `read`, `write` or, for admins, `schema` or `admin`, up to what the assistant asked for. PKCE with S256 is required.
4. `POST /api/oauth/token`: `authorization_code` and `refresh_token`. Access tokens last an hour, and a connection 90 days from its last refresh. Every refresh replaces both tokens; using an old refresh token again ends the connection.
5. `POST /api/oauth/revoke` (RFC 7009).

These endpoints answer in OAuth's own formats, without the usual envelope. A connection acts as the person, within what they picked, and works only at `/api/mcp` and under `/api/connect`, not in the rest of the API. It is listed with the API tokens (`connection: true`) and revoked there.

**Tools from plugins.** A plugin offers its private routes as tools in its manifest, and assistants see them as `<pluginId>__<name>` while it is on (hyphens become `_` in code: `crm.telco_lines__set_line_state`):

```json
"routes": [{ "name": "reference", "permission": "entries:write" }],
"mcp": { "tools": [{
  "name": "create_reference", "route": "reference", "destructive": false,
  "description": "Get the Multibanco entity and reference a customer pays an unpaid invoice with.",
  "inputSchema": { "type": "object", "properties": { "invoiceId": { "type": "string" } }, "required": ["invoiceId"], "additionalProperties": false }
}] }
```

The route must declare its `permission`, which the tool then needs. The host checks the input against `inputSchema` before the call, and the answer against `outputSchema` when there is one. Schemas may use `type`, `properties`, `required`, `additionalProperties`, `enum`, `items`, `minimum`/`maximum`, `minLength`/`maxLength`, `minItems`/`maxItems` and annotations; a manifest with any other keyword is refused. The checks apply to tool calls: a route called over HTTP checks its own input.

### Apps with OAuth

An app that works for a person, such as the Cloudflare OS gatekeeper, connects the same way as an assistant and then uses the API under `/api/connect`: `/api/connect/entries/customers` is `/api/entries/customers`. It answers only to `Authorization: Bearer`, never to a session, and reaches only `entries`, `files`, `search`, `dashboard`, `schema`, `settings` and `tools`. An app that changes collections, fields or settings asks for the `schema` scope, not `admin`. API tokens work there too. Behind Cloudflare Access it is the one path to make public for such apps; the rest of the API stays closed. Its changes carry `via: "connect"` in their hooks' `origin`.

Plugins' tools, for apps that do not speak MCP:

| Method | Path | Returns |
| --- | --- | --- |
| GET | `/api/tools` | `{ items: Array<{ name, description, effect: "read" \| "write" \| "destructive", inputSchema, outputSchema \| null }> }`, those you may use |
| POST | `/api/tools/:name` | the tool's answer. The body is its input, checked against `inputSchema`; 404 `TOOL_NOT_FOUND` for one you may not use |

## Plugins (admin)

| Method | Path | Body | Returns |
| --- | --- | --- | --- |
| GET | `/api/plugins` | | `{ installed: Plugin[], available: CatalogPlugin[] }` |
| POST | `/api/plugins` | `{ id }` from the catalog, or `{ manifest, code }` to upload; `accept?` | `Plugin`, 201 |
| POST | `/api/plugins/:id/enable` | | `Plugin` |
| POST | `/api/plugins/:id/disable` | | `Plugin` |
| DELETE | `/api/plugins/:id` | | `{ deleted: true }`: removes the plugin and its data |
| GET | `/api/plugins/:id/settings` | | `{ fields: Record<key, SettingField>, values, secretsSet: Record<key, boolean> }` |
| PATCH | `/api/plugins/:id/settings` | `{ values }` (an empty secret keeps the stored one) | same as GET |
| GET | `/api/events?plugin=&status=` | | `{ items: Event[] }`: after-hook deliveries |
| POST | `/api/events/:pluginId/:eventId/retry` | | `{ ok: true }` |
| any | `/api/plugins/:id/routes/:route` | the route's input | the route's output |

```ts
interface Plugin { id: string; name: string; version: string; description: string | null; author: string | null; sandboxed: boolean; enabled: boolean; capabilities: string[]; access: string[]; hooks: string[]; routes: string[]; tools: Array<{ name: string; description: string; destructive: boolean }>; pages: PluginPage[]; widgets: PluginWidget[]; panels: PluginPanel[]; actions: PluginAction[]; alerts: string[]; schema: { collections: string[]; fields: string[] }; hasSettings: boolean; update: { version: string; access: string[] } | null; installedAt: string }
interface PluginPanel { pluginId: string; id: string; title: string; collections: string[]; home: string | null } // home: the group of the collections the plugin brings or extends (in /api/app)
interface PluginAction { pluginId: string; id: string; label: string; collections: string[]; icon: string | null; confirm: string | null; danger: boolean }
interface Event { eventId: string; event: string; pluginId: string; status: "pending" | "done" | "failed"; attempts: number; nextAttemptAt: string; lastError: string | null; createdAt: string; updatedAt: string }
interface SettingField { type: "string" | "secret" | "number" | "boolean" | "select"; label: string; description?: string; default?: unknown; multiline?: boolean; min?: number; max?: number; options?: Array<{ value: string; label: string }> }
interface CatalogPlugin { id: string; name: string; version: string; description: string | null; author: string | null; sandboxed: boolean; capabilities: string[]; access: string[] } // access: capabilities, plus "host:<name>" and "public:<route>"
```

A plugin with pages or widgets answers `POST /api/plugins/:id/routes/admin` with Block Kit: the body is an interaction (`{ type: "page_load", page }` with `page` = the page's `path`, or `"widget:<id>"`; `{ type: "block_action", action_id, value?, page }`; `{ type: "form_submit", action_id, values, page }`), and the answer is `{ blocks, toast?, refresh?, navigate? }`.

**Entry panels and actions.** A plugin declares them in its manifest for some collections (`admin.panels: [{ id, title, collections }]`, `admin.actions: [{ id, label, collections, icon?, confirm?, danger? }]`), and the app shows them on those collections' entry pages:

- A panel loads with `{ type: "panel_load", panel, entry: { collection, id } }`; its buttons and forms send `block_action` / `form_submit` with the same `panel` and `entry`, and need `entries:write`.
- An action runs with `{ type: "entry_action", action, entry: { collection, id } }` and needs `entries:write`. It answers `{ toast?, refresh?, navigate? }`; `refresh` reloads the entry and its panels.

The host checks the plugin declared that panel or action for that collection, loads the entry as the caller, and passes it to the plugin as `ctx.ui = { surface: "entry-panel" | "entry-action", extensionId, entry }`. Anything else the request says about the entry is dropped. 404 for an undeclared panel, action or collection; 400 without `entry`.

**Routes.** Private routes need `X-CRM-Request: 1` with a session cookie, whatever the method, since a plugin may write on a GET. When the caller lacks `entries:write`, the plugin cannot write entries for them either: `ctx.entries.create`, `update`, `trash` and `delete` fail with 403. Public routes take 60 requests a minute per address and bodies up to 1 MB.

**Entry alerts.** A plugin with `admin.alerts: { collections }` is asked, when an entry of those collections is opened, for what an agent should know first. `GET /api/entries/:collection/:id/alerts` loads the entry once and calls every such plugin's `admin` route in parallel with `{ type: "alerts_load" }` and `ctx.ui = { surface: "entry-alerts", extensionId: "alerts", entry }`; each answers `{ alerts: [{ title, description?, tone }] }`, at most 5. A plugin that fails or answers badly is logged and left out.

**Hooks need a capability.** A hook's event carries whole entries or whole emails, so subscribing to it is reading them: `entry:*` hooks need `entries:read`, `email:beforeSend` and `email:afterSend` need `email:events`, and `email:deliver` needs `email:transport`. What `entry:beforeSave` returns is saved only when the plugin has `entries:write`; without it the plugin can still cancel. `email:events` lets `email:beforeSend` change the message as well as read it, but not who it is from. A manifest that declares such a hook without the capability is refused, and a stored one is not called.

**Upgrades and access.** Installing an installed plugin upgrades it. When the new version declares capabilities, `allowedHosts` or public routes the installed one did not have, the call fails with 409 `CAPABILITY_ESCALATION` and `details.added` (`["entries:write", "host:api.example.com", "public:submit"]`), and the installed version stays. Send it again with `accept` naming all of them to go ahead. `Plugin.update` says when the catalog has a newer version, and what more it would reach. A native plugin's code follows the deployment, but access it adds also waits for this.

**Plugin storage.** `storage: { <name>: { indexes?, uniqueIndexes? } }` in a manifest. An index is a field, or a list of up to 5 fields for one index over all of them; `query` can filter and sort by any field named in one. When another item already has the values of a unique index, `ctx.storage.<name>.put` fails with 409 `UNIQUE_CONFLICT`; items missing one of its fields never clash. An upgrade adds and drops indexes to match, and fails with the same code if stored data already repeats a value that must now be unique.

**Secrets.** Settings of type `secret` are encrypted (AES-GCM) with the deployment's `ENCRYPTION_KEY`, bound to their plugin and setting, and the API never returns them. Without a key, saving one fails with 501 `ENCRYPTION_KEY_MISSING`.

**Templates** can name catalog `plugins`, which are installed when the workspace is set up.

**Collections and fields from plugins.** With the `schema:write` capability, a manifest's `schema: { collections?: [...], fields?: { <collection>: [...] } }` is created when the plugin is installed: `child` or `global` collections, and fields on existing ones, in the shape of `POST /api/schema/...`. A clash with a collection or field the plugin does not own fails the install with 409 `SCHEMA_CONFLICT`, and nothing is created. On upgrade, a new version's additions are created, and a field of its own whose definition changed since the installed version is updated as `PATCH` would: only what the author changed, so the workspace's own edits to the rest stay; a type change other than between `number` and `money` fails the upgrade with 409 `FIELD_TYPE_CHANGE`, and the installed version stays. While the plugin is installed its collections and fields are marked with `plugin` and cannot be deleted; uninstalling leaves them, and their entries, to the workspace.

## Maintenance

| Method | Path | Returns |
| --- | --- | --- |
| POST | `/api/customers/:id/reindex` | `{ entries: number }`: rebuilds the directory's index rows from the customer's database |
