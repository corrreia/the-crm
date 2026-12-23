# the-crm

A CRM for businesses that sell to people (B2C), to companies (B2B), or both, built to hold millions of customers. Its plugin system follows the architecture of [EmDash](https://github.com/emdash-cms/emdash): capabilities, hooks, sandboxed isolates and Block Kit pages. EmDash is a CMS, so the-crm takes its architecture and none of its CMS features: there are no drafts, no publishing, no slugs, no SEO and no media library. You save, and the change is there.

- **One Durable Object per customer.** Each end customer, a person or a company, gets its own Durable Object with its own SQLite database (up to 10 GB). That database holds the customer and everything it owns: contacts, contracts, subscriptions, invoices, notes, and any collection you add.
- **One deployment per business.** Each has its own address, its own Worker and its own data. One more Durable Object is its directory: it holds the schema, people, API tokens, installed plugins and their data, and an index of every customer's entries, which lists, filters and search read.
- **Schema in the database.** Collections and fields are rows; every collection is a real table with one typed column per field. Add a field to customers in the app and every customer's database picks it up the next time it's touched.
- **One app, at the root.** The CRM is a single React app served from `/`, sign-in included, with its API at `/api`. It's built with [Kumo](https://kumo-ui.com), TanStack Router and Query.
- **Plugins, EmDash's way.** Capabilities, `entry:*` hooks, routes, cron, storage, and Block Kit pages and widgets. Plugins run natively or sandboxed in a Worker Loader isolate with no network of its own.

```
       crm.example.com ─▶ edge Worker ── who is signed in ──▶ D1 (Better Auth)
                                  │
             /  ·  /api/*         ▼
                    ┌────────────────────────┐         ┌──────────────────────┐
                    │ WorkspaceDO (directory)│──exec──▶│ CustomerDO  ana      │  co_customers, co_contracts,
                    │ schema · people· tokens│         │                      │  co_subscriptions, co_invoices…
                    │ plugins · outbox · cron│◀─index──┤                      │
                    │ ix_* index · search    │   ops   └──────────────────────┘
                    └───────────┬────────────┘         ┌──────────────────────┐
                                └──────────exec───────▶│ CustomerDO  globex   │  …one per customer
                                                       └──────────────────────┘
```

[docs/architecture.md](docs/architecture.md) explains the design: ids, scopes, lazy migrations, how the index stays right, and the limits.

## What it has

- **Customers**, a person or a company, with the fields a business needs (email, phone, tax ID, lifecycle, billing email, address, currency) and any you add.
- **Billing records**: contracts (dates, renewal, notice period, value), subscriptions (plan; billing period: monthly, quarterly, semiannual, yearly or custom; current period, quantity, amount), invoices (number, state, dates, period, subtotal, tax, total, the billing system's id and link), and a plans catalog. The CRM records billing; a billing system or a plugin charges.
- **Contacts and notes** on each customer: calls, emails, meetings and notes.
- **Custom collections**, owned by a customer (the default, stored in the customer's object) or global (stored in the directory, like plans).
- **Files** on any entry: a contract's PDF, a visit's photos. They are in the business's own R2 bucket, read only through the CRM, and go when the entry or customer is deleted for good.
- **People and roles**: viewer (reads), member (creates, edits and trashes), manager (also deletes for good), admin (also schema, settings, people, tokens and plugins). They get in by invite, with a passkey, a link by email or an account from elsewhere; API tokens are scoped to `read`, `write` or `admin`.

## Layout

```
packages/core              the runtime: schema, entries, customers, auth, plugins, the HTTP API
packages/cloudflare        WorkspaceDO, CustomerDO, files in R2, Worker Loader sandbox, PluginBridge, edge Worker (createCrm)
packages/blocks            Block Kit: the blocks plugins return and their Kumo renderer (from EmDash, MIT)
packages/plugin-cli        crm-plugin build | publish
plugins/*                  audit-log (native); webhooks, lead-scoring, web-forms, follow-ups, support-tickets, resend (sandboxed)
                           telecom: telco-lines, number-portability, loyalty-period, multibanco, network-outages, pt-validation
apps/admin                 the app, built into apps/server/public
apps/server                the deployable Worker (cloudflare.config.ts, the cf CLI)
```

## Run it

```sh
pnpm install
cd apps/server
pnpm dev                                   # builds plugins and the app, then cf dev
```

It needs two secrets, locally in `apps/server/.dev.vars`:

```sh
cat > .dev.vars <<END
AUTH_SECRET=$(openssl rand -base64 32)
ENCRYPTION_KEY=crm_enc_v1_$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')
END
```

Open http://localhost:8787. A new deployment starts on its setup page: name the workspace, pick what it starts with, and you are its first admin. Add a passkey when it offers one. Whoever opens that page first becomes the admin, so do it right after deploying, or put Cloudflare Access in front first.

What it can start with: `essentials` (customers, contacts and notes), `billing` (plus plans, contracts, subscriptions and invoices), or a template the deployment adds. The demo adds `telecom-pt`, which installs the telecom plugins. Every seeded field but the customer's name can be removed afterwards.

- `AUTH_SECRET` signs the cookies of signed-in people. Changing it signs everyone out.
- `ENCRYPTION_KEY` encrypts what plugins keep as secrets, such as an email provider's key, so a copy of the database does not give them away. Keep a copy: without it, those secrets have to be entered again. To replace it, put the new one first and the old one after a comma; each secret moves to the new key the next time it is read.

Configuration lives in `apps/server/cloudflare.config.ts` (the `cf` CLI): the D1 database `AUTH_DB` and the R2 bucket `FILES` under `env`, and `WorkspaceDO` and `CustomerDO` under `exports` with SQLite storage, which the Worker reaches through `exports` from `cloudflare:workers`. To go live, set the secrets, give the Worker its address, and run `pnpm deploy` (`cf deploy`). The Worker creates and updates its own tables.

A business's own deployment needs no fork. Keep it in a repository of its own, with this one as a git submodule: a `cloudflare.config.ts` with its account, address and settings, and an entry point that calls `createCrm()` with the plugins it offers, as `apps/server/src/index.ts` does. That keeps its details out of this repository, and updating is moving the submodule forward.

### Signing in

People are invited; nobody signs up. They get in with a passkey, a link by email, or a Google, Microsoft or GitHub account, through [Better Auth](https://better-auth.com). Passkeys need `https` or `localhost`, and belong to one address: move the CRM to another and people add new ones.

To offer a provider, register an OAuth app with it whose callback is `https://crm.example.com/api/auth/callback/google` (or `microsoft`, `github`). Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, and add `"GOOGLE"` to `SIGN_IN` in `cloudflare.config.ts`. `MICROSOFT_TENANT` is one company's directory id, or `common`; with `common`, request the `xms_edov` claim, or people have to link the account from their account page first, since any company can write any email on its accounts. `oidc()` from `@the-crm/core/sign-in` adds any other OpenID Connect provider. Plugins can't add ways to sign in: whoever answers "who is this?" could be anyone.

### Behind Cloudflare Access

[Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/access-controls/) can stand in front of the whole CRM and do the signing in. Passkeys, email links and providers are then off: whoever Access lets through is the person here with that email, or becomes one if they were invited. Access decides who reaches the CRM; roles, invites and disabling people stay in the CRM.

1. In Zero Trust, add a self-hosted application for the CRM's address, with a policy for your people. Only allow login methods that prove the email is theirs: the CRM believes the address Access gives.
2. Set `ACCESS_TEAM_DOMAIN` (`acme.cloudflareaccess.com`) and `ACCESS_AUD` (the application's AUD tag) in `cloudflare.config.ts`, and deploy. With only one of them, nothing works, on purpose.
3. Assistants, API clients and website forms can't pass Access's sign-in page. For the ones you use, add [public path overrides](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/#make-specific-paths-public); the CRM still checks their tokens:
   - assistants: `/api/mcp`, `/.well-known/*`, `/api/oauth/register`, `/api/oauth/token`, `/api/oauth/revoke`. 
   - apps with OAuth, such as the Cloudflare OS gatekeeper: `/api/connect/*`, and the same ones except `/api/mcp`. It takes tokens only, never a session
   - never open `/oauth/authorize`, `/api/oauth/authorize` or all of `/api/oauth/*`: that is where the person approving an assistant proves who they are
   - a plugin's public route: `/api/plugins/<id>/routes/<route>`
   - API clients: better a service token of Access's, sent along with the CRM's own. A path made public stops working in the app, which needs Access's word on every request.

The assistants' paths can be a second application, a Bypass for everyone on those paths and nothing else. A more specific path wins, so the first one needs no change:

```sh
npx cf zero-trust access applications create --body '{
  "type": "self_hosted", "name": "CRM - assistants and apps", "domain": "crm.example.com/api/mcp", "app_launcher_visible": false,
  "destinations": [
    { "type": "public", "uri": "crm.example.com/api/mcp" },
    { "type": "public", "uri": "crm.example.com/api/connect/*" },
    { "type": "public", "uri": "crm.example.com/.well-known/*" },
    { "type": "public", "uri": "crm.example.com/api/oauth/register" },
    { "type": "public", "uri": "crm.example.com/api/oauth/token" },
    { "type": "public", "uri": "crm.example.com/api/oauth/revoke" }
  ],
  "policies": [{ "name": "Bypass: the CRM checks assistants\u0027 tokens", "decision": "bypass", "include": [{ "everyone": {} }], "precedence": 1 }]
}'
```

It takes up to a minute to apply. To check: `curl -i -X POST https://crm.example.com/api/mcp` answers 401 from the CRM, and `/oauth/authorize` still redirects to Access.

On a new deployment do this before the setup, which then takes the first admin's email from Access. On one in use, first check that an admin's email here is the one they have in Access; if nobody can get in, empty both settings and deploy again. Signing out ends the person's Access session, in every application behind it. Someone signed out or removed in Access may keep a copied token until it expires, so to shut a person out at once, disable them in the CRM too.

Locally there is no Access: put `ACCESS_TEAM_DOMAIN=` and `ACCESS_AUD=` in `.dev.vars` to sign in the usual way.

### Email

Email leaves through [Cloudflare Email Sending](https://developers.cloudflare.com/email-service/), by the `EMAIL` binding. Set up a domain for it in the account, and set `EMAIL_FROM` to an address on it: that is what email is from until an admin adds others (`billing@example.com`) in Settings → Email, and chooses which ones each plugin may send from. Any address works whose domain is set up in the account. Locally nothing is sent: `cf dev` prints each email and where it saved it.

## The API

JSON over HTTP, with Bearer tokens. [docs/api.md](docs/api.md) has every endpoint, and `/api/openapi.json` describes the workspace's own collections and fields to tools. The [Cloudflare OS Gatekeeper](integrations/cloudflare-os-gatekeeper) is an app that uses it, with a person approving each change. AI assistants connect to `/api/mcp`, where they write code against the CRM (Code Mode): they register themselves and a person approves them in the app.

```sh
T=crm_…; A=http://localhost:8787/api
curl -H "authorization: Bearer $T" "$A/entries/customers?q=globex"
curl -H "authorization: Bearer $T" -H 'content-type: application/json' -X POST "$A/entries/customers" \
  -d '{"data":{"name":"Globex Lda","kind":"company","tax_id":"PT509876543"}}'
curl -H "authorization: Bearer $T" -H 'content-type: application/json' -X POST "$A/entries/subscriptions" \
  -d '{"customerId":"<customer id>","data":{"name":"Pro","billing_period":"yearly","amount":490}}'
curl -H "authorization: Bearer $T" "$A/entries/customers/<id>?include=related"   # with the first page of everything it owns
curl -H "authorization: Bearer $T" "$A/entries/invoices?customer=<id>&filter=%7B%22state%22%3A%22issued%22%7D"
curl -H "authorization: Bearer $T" -H 'content-type: application/json' -X PATCH "$A/entries/customers/<id>" \
  -d '{"version":3,"data":{"lifecycle":"churned"}}'
curl -H "authorization: Bearer $T" -H 'content-type: application/json' -X POST "$A/schema/collections/customers/fields" \
  -d '{"slug":"segment","label":"Segment","type":"select","options":["smb","enterprise"]}'
```

Responses are `{ "success": true, "data": … }` or `{ "success": false, "error": { "code", "message", "details" } }`. An update that sends the `version` it read fails with `CONFLICT` when someone else saved in between.

## Tests

```sh
pnpm -r typecheck
pnpm --filter @the-crm/core test      # on node:sqlite, one in-memory database per customer
pnpm --filter @the-crm/server e2e     # cf dev: real Durable Objects and Worker Loader
```

## Writing a plugin

Native: runs in the directory object.

```ts
import { definePlugin } from "@the-crm/core/plugin";

export default definePlugin({
	id: "slack-renewals",
	version: "1.0.0",
	capabilities: ["entries:read", "network:request"],
	allowedHosts: ["hooks.slack.com"],
	settings: { webhook: { type: "secret", label: "Slack webhook URL" } },
	hooks: {
		"entry:afterSave": async (event, ctx) => {
			if (event.collection !== "contracts" || !event.changes.includes("state")) return;
			const url = await ctx.settings.get<string>("webhook");
			if (url) await ctx.http!.fetch(url, { method: "POST", body: JSON.stringify({ text: `Contract ${event.entry.title}: ${event.entry.data.state}` }) });
		},
	},
});
```

Sandboxed: the same handlers, with the manifest in `crm-plugin.json`:

```ts
import type { SandboxedPlugin } from "@the-crm/core/plugin";
export default { hooks: { "entry:afterSave": async (event, ctx) => { /* … */ } } } satisfies SandboxedPlugin;
```

`crm-plugin build` bundles it into one module, checks that the hooks and routes it exports match the manifest, and writes `dist/manifest.json`, `dist/plugin.js` and `dist/catalog.js`. Add `catalog.js` to a deployment's catalog, or upload the plugin with `crm-plugin publish --url https://crm.example.com --token crm_…`.

### Hooks

| Hook | When | Can |
| --- | --- | --- |
| `entry:beforeSave` | before a create or update | `{ cancel, reason }`, or change the data (needs `entries:write`) |
| `entry:beforeDelete` | before trash or permanent delete | cancel |
| `email:beforeSend` | before an email goes out | change it, or cancel |
| `email:deliver` | exclusive: one provider sends the email | |
| `entry:afterSave` `entry:afterDelete` `email:afterSend` | after commit, through the outbox, in order | throw to be retried |
| `plugin:install` `plugin:activate` `plugin:deactivate` `plugin:uninstall` | lifecycle | |
| `cron` | a task the plugin scheduled is due | |

### Capabilities

`entries:read` `entries:write` `entries:delete` `schema:read` `users:read` `email:send` (only from the addresses an admin gave it) `network:request` (only `allowedHosts`) `network:request:unrestricted`. Every plugin gets `kv`, `settings`, its declared `storage` collections, `cron` and `log`. Outbound requests never reach private or loopback addresses, and every redirect hop is checked again. A plugin's own writes don't trigger its own hooks, and chains of plugin-triggered writes stop at depth 5.

### Routes, pages and widgets

A plugin can offer its private routes to AI assistants as tools, with `mcp.tools` in its manifest; see [docs/api.md](docs/api.md#ai-assistants-mcp).

Routes are served at `/api/plugins/<id>/routes/<route>`. They are private by default (any signed-in user; set `permission` to require more). A route with `public: true` needs no sign-in and answers with CORS, for website forms and incoming webhooks; it takes JSON or a plain HTML form post. A plugin with `admin.pages` (its own pages in the app) or `admin.widgets` (dashboard cards) implements an `admin` route that receives Block Kit interactions and returns `{ blocks }`, built with `blocks` and `elements` from `@the-crm/core/plugin`. The app draws them with Kumo; plugins never send markup.

## License

[MIT](LICENSE). `packages/blocks` comes from [EmDash](https://github.com/emdash-cms/emdash), Copyright 2026 Cloudflare Inc., also under the [MIT License](packages/blocks/LICENSE).
