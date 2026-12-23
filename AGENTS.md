Guidance for agents working in this repository. Read README.md first for the architecture.

# Rules

- **One deployment per business, one CustomerDO per end customer.** This is not a hosted service: never add anything that tells two businesses apart. The one WorkspaceDO (`idFromName("workspace")`) is the directory: schema, people, tokens, plugins, global collections, and the index (`ix_*`, `_crm_search`) that lists and search read. A CustomerDO (`idFromName(customerId)`) holds that customer and every entry of its `child` collections. Nothing is shared between customers; the edge Worker talks only to the WorkspaceDO. docs/architecture.md has the details.
- **The directory's index must never move backwards.** Index changes carry the entry's version and are applied with a version guard; deletes and purges name their customer. A CustomerDO records every index change in `_crm_index_outbox` in the same transaction as the write, and resends it until the directory confirms.
- **Schema in the database.** Collections and fields are rows in `_crm_collections`/`_crm_fields`; every collection is a real table `co_<slug>` with one typed column per field. Never store entry fields as EAV or JSON blobs. Make every schema change inside `rt.changeSchema(...)`, so the tables follow in the same transaction. A schema change bumps `schema_version`; CustomerDOs migrate lazily when a call carries a newer one.
- **A CRM, not a CMS.** No drafts, publishing, slugs, revisions, bylines, locales, SEO, media or menus, in the API, the data model or the app. A save is live at once; conflicts are caught with the entry's `version`. docs/api.md is the API contract: change it with the code.
- **Keep customers' objects small.** There are millions. No secondary indexes in a CustomerDO, tables created on first write, no stored schema; anything that needs to sort or filter across customers reads the directory's index.
- **Copy EmDash's architecture, not its identity or its features.** The plugin system (capabilities, hooks, sandbox, Block Kit) follows EmDash. Names and paths are the-crm's own: the app is one page at `/` (setup at `/setup` and sign-in at `/login` included), the API is at `/api`, tokens are `crm_…`, the CSRF header is `X-CRM-Request`, hooks are `entry:*`. When reusing EmDash code, rename anything users or API clients see, and leave out what only a CMS needs.
- **Never interpolate into SQL.** Values are always `?` parameters. Identifiers go through `assertIdentifier()`/`q()` in `packages/core/src/db/driver.ts`. The only SQL literals built from strings are plugin storage index predicates, from ids that `validateManifest` has already restricted to `[a-z0-9-_]`.
- **The SQL driver is synchronous.** Do not `await` inside `db.transaction(...)`. Run "before" hooks first, then write synchronously, and put "after" work in the outbox in the same transaction.
- **One place decides what a plugin can do:** `buildPluginContext` in `packages/core/src/plugins/context.ts`. Native plugins get its object directly; sandboxed plugins reach the same object through `dispatchBridgeCall`. When adding a plugin API, add it there, to the bridge allow-list in `sandbox.ts`, to `BRIDGE_CLIENT_SOURCE`, and to the types, then test both modes.
- **Sandboxed plugins are untrusted.** Their isolate has `globalOutbound: null` and a `BRIDGE` binding whose props (which plugin) the host sets. Every bridge call carries an invocation id the host issued and still holds. Isolates are keyed by plugin + code hash.
- **Plugins never send markup to the app.** They return Block Kit blocks (`@the-crm/blocks`), which the app renders with Kumo, every string as React text. The `admin` route's response goes through `validateBlockResponse`.
- **The app** is `apps/admin`: React + [Kumo](https://kumo-ui.com) + TanStack Router and Query, built into `apps/server/public`, which is not committed. Kumo components and semantic tokens, no raw colours and no `dark:` variants. the-crm's own logo and initials avatars, never EmDash's.
- **Assistants write code; apps use the API.** `/api/mcp` has one tool, `codemode` (`packages/core/src/api/codemode.ts`), whose description never passes 5,000 characters: add functions in `mcp.ts`, with what they answer in `RETURNS`, not tools. Its code runs in a Worker Loader isolate with no network and no bindings. Apps with OAuth use `/api/connect`, which takes tokens only and must never reach anything that hands out access.
- **Better Auth proves who someone is; the directory says who may come in.** Better Auth (`packages/core/src/sign-in`) runs in the edge Worker over the `AUTH_DB` D1 and keeps sessions, passkeys and linked accounts. People, roles and invites stay in the WorkspaceDO, which Better Auth asks through the `Door` (`packages/core/src/auth/people.ts`); both use the same person id. Don't write sign-in code Better Auth already has. No way of signing in creates a person except an invite and the first setup, and a provider's email counts only when the provider vouches for it. Providers come from `createCrm({ signIn })`, never from a plugin. Sign-in links and invites skip every email hook (`Mailer.sendOwn`).
- **Cloudflare Access replaces Better Auth when it is configured** (`packages/core/src/sign-in/access.ts`), never adds to it. Its token's signature, issuer and audience are always checked, and the `Door` still says who may come in.
- **Only the edge names the signed-in person**, in `x-crm-user`, and the address Access proved, in `x-crm-email`, after deleting any a client sent. The directory checks the person on every request.
- **The host decides who an email is from.** `packages/core/src/email/mailer.ts` picks the sender; plugins and hooks can only choose among the addresses an admin gave them.
- **Migrations are forward-only.** Append to `WORKSPACE_MIGRATIONS` or `CUSTOMER_MIGRATIONS` in `packages/core/src/db/migrations.ts`, or to `AUTH_MIGRATIONS` in `packages/core/src/sign-in/database.ts` (a test compares it with what the installed Better Auth wants); never edit one that shipped.
- Handlers return data or throw `CrmError(code, message, status)`; `handleRequest` turns that into `{ success, data | error }`. Never expose an unexpected error's message to clients.
- Comments explain a non-obvious "why", not what the code does.

# Checks

```sh
pnpm -r typecheck
pnpm build                           # plugins + the app
pnpm --filter @the-crm/core test
pnpm --filter @the-crm/server e2e   # real workerd: Durable Objects + Worker Loader
```

Core tests run a workspace with `localCustomers()` (one in-memory database per customer, structured cloning across the call) from packages/core/src/testing/node-sqlite.ts. Tests for plugin behaviour use `localSandboxRunner` (packages/core/src/testing/node-sqlite.ts), which runs bundles through the real bridge client and `bridgeCall`, with structured cloning at the boundary.
