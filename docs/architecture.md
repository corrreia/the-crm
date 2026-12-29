# the-crm architecture

the-crm is a CRM for businesses that sell to people (B2C), to companies (B2B), or both. A deployment is one business, on its own Cloudflare account and address: there is nothing to tell two businesses apart, because there never are two. Its **customers** are people or companies, and it may have millions of them.

## Where things live

```
          edge Worker  (who is signed in) ───── D1  (sessions, passkeys, linked accounts)
                                 │
          WorkspaceDO  (one)                    CustomerDO  (one per customer)
          ─────────────────────────────         ──────────────────────────────
          schema: collections + fields          the customer row (co_customers)
          people, roles, API tokens             its contacts, contracts, subscriptions,
          plugins: manifests, code, settings,     invoices, notes, and any custom
            KV, storage, cron                     customer-owned collection (co_*)
          global collections (co_plans …)       index outbox: changes the directory
          index of every entry (ix_*)             has not confirmed yet
          full-text search (_crm_search)
          event outbox for after hooks
```

- **WorkspaceDO**, `idFromName("workspace")`: the directory, and the only object the edge talks to. Every API request goes to it: it checks permissions, runs `before` hooks, calls the customer's object, updates the index, and queues `after` hooks.
- **CustomerDO**, `idFromName(customerId)`: everything one customer owns, in real typed tables, one column per field. A million customers are a million objects, each awake only while someone works on that customer. Only the directory calls it. Customers share no database.
- **R2** (`FILES`): the bytes of the files people attach to entries, each under its id. Nothing reads it but the WorkspaceDO.
- **D1** (`AUTH_DB`): who is signed in. It is Better Auth's, and holds nothing about customers.

### Ids

Entry ids are ULIDs. The customer's id is the id of its `customers` entry, which names its object. The directory's index maps every entry's id to its customer, so `GET /api/entries/contracts/<id>` finds the right object with one indexed read.

### Schema

Collections and fields live in the WorkspaceDO (`_crm_collections`, `_crm_fields`). Each change bumps `schema_version`.

Each collection has a **scope**:

- `customer`: exactly one, `customers`. One row per CustomerDO.
- `child` (the default for new collections): entries owned by a customer, stored in its object. Every entry carries its `customerId`; a customer's page shows the first page of each of its collections, and each entry links back to its customer.
- `global`: workspace-wide catalogs such as plans, stored in the WorkspaceDO.

A CustomerDO migrates lazily. Every call carries the current `schema_version`; an object with an older one answers "stale", the directory resends the call with the schema snapshot, and the object alters its tables before serving it. A customer nobody touches never pays for a migration.

A CustomerDO keeps its storage small, since there are millions of them: it stores only the schema's version, not the schema (an object that wakes up answers "stale" once and gets it in memory); it creates a collection's table on the first write to it, so a customer with no invoices has no invoices table; its tables are `WITHOUT ROWID` with no secondary indexes, since each holds one customer's rows. Lists, filters and sorting across customers read the directory's index instead. A customer deleted for good drops its tables, and once the directory confirms, its whole object.

### Writes and the index

1. The WorkspaceDO validates the data against the schema, checks unique fields and references against its index, and runs `before` hooks.
2. It calls the CustomerDO, which writes in one transaction and records the index change in its own outbox in that same transaction.
3. The CustomerDO's answer carries the index change; the directory applies it at once, so lists and search are current when the request returns.
4. If the directory never confirms (it crashed between steps 2 and 3), the CustomerDO's alarm resends the change after 30 seconds. Changes carry the entry's version, so a late or repeated change never overwrites a newer one, and a delete names its customer, so it cannot remove an entry that has moved to another customer.

A `child` entry moves to another customer when an update changes its `customerId`: the directory copies it into the new customer's object and deletes it from the old one. `POST /api/customers/<id>/reindex` rebuilds a customer's index rows from its object.

### Files

An entry's `file` field holds each file's id, name, size and type. The directory's `_crm_files` has a row per file: which entry and customer hold it, and `due_at`, when its bytes are deleted. An upload streams through the WorkspaceDO to R2, never held in memory, and is due in a day until an entry is saved with it.

R2 and the databases share no transaction, so the order is what keeps them right. A file is claimed for its entry before the entry is written, and let go only after: a crash in between can leave a file too many, never an entry whose file is gone. Files of deleted entries and customers become due as the directory applies the index change, which the CustomerDO resends until confirmed, so those are not missed either. The WorkspaceDO's alarm deletes what is due, and a file that is due can no longer be claimed.

### Limits

- The directory is in every request's path. A Durable Object serves roughly a thousand simple requests a second, so that's the ceiling; customers' objects add capacity, not throughput.
- The index holds a row per entry with the fields marked `indexed`, plus search text for fields marked `searchable`. At a few hundred bytes per entry, the directory's 10 GB holds tens of millions of entries. Keep `indexed` to the fields you filter and sort by.

### Templates

A workspace starts from a template, picked on the setup page. `essentials` (the default) brings customers, contacts and notes; `billing` adds plans, contracts, subscriptions and invoices. A deployment can add its own, with the catalog plugins they install: the demo adds `telecom-pt`. Afterwards the schema is the business's: every seeded field but the customer's name can be removed, and collections other than customers too. Amounts are `money` fields, in the workspace's currency.

| Collection      | Scope    | What it holds                                                                                |
| --------------- | -------- | -------------------------------------------------------------------------------------------- |
| `customers`     | customer | Person or company (`kind`), name, email, phone, tax ID, lifecycle, billing email, address |
| `contacts`      | child    | People at a company customer                                                                 |
| `contracts`     | child    | Number, state, start and end, auto-renew, notice period, value                               |
| `subscriptions` | child    | Plan, state, billing period (monthly, quarterly, semiannual, yearly, custom), current period, quantity, amount |
| `invoices`      | child    | Records only: number, state, dates, period, subtotal, tax, total, external id and link       |
| `notes`         | child    | Calls, emails, meetings and notes                                                            |
| `plans`         | global   | The catalog subscriptions refer to                                                           |

All of them take custom fields, and an admin can add collections. The CRM **records** billing; it never charges.

## API

The app is one page served from `/`, its setup and sign-in pages included; there is no public site and no separate admin path. The API is at `/api`, and [api.md](api.md) describes all of it: `app` (everything the app needs to draw itself), `schema`, `entries/:collection[/:id]`, `search`, `dashboard`, `settings`, `sign-in`, `invites`, `users`, `tokens`, `plugins`, `plugins/:id/routes/:route`, `events`. Responses use the `{ success, data | error }` envelope.

An entry is `{ id, collection, customerId, title, data, version, createdBy, createdAt, updatedAt, deletedAt }`. There is no draft or published state: a save is live at once. A save may send the `version` it started from, and fails with `409 CONFLICT` if someone saved in between.

### Signing in

[Better Auth](https://better-auth.com) runs in the edge Worker, at `/api/auth`, over D1: passkeys, links by email, Google, Microsoft, GitHub and any OpenID Connect provider. It proves who somebody is. Who may come in, and as what, is the directory's: it holds the people, their roles and the invites, and Better Auth asks it (the `Door` in `packages/core/src/auth/people.ts`) before it creates a person or a session. Both know a person by the same id.

On an API request the Worker works out the person from the cookies and names them to the directory in a header, which it strips from what clients send. The directory checks the person on every request, so disabling somebody is immediate; their sessions are deleted too. The Worker brings D1's tables up to date by itself.

With Cloudflare Access in front, Better Auth is not used. The Worker checks the signature of the token Access adds to every request (`packages/core/src/sign-in/access.ts`), asks the same `Door` who has that email, and names the person to the directory as above. It never believes the header without the signature, since a request may reach the Worker at an address Access does not cover.

The app signs in with a cookie session and sends `X-CRM-Request: 1`, required for writes and for plugins' private routes, which a cross-site form cannot. API clients send `Authorization: Bearer crm_…`.

## Plugins

Native or sandboxed (Worker Loader, `globalOutbound: null`), with capabilities, hooks, routes, KV, storage, settings, cron, and Block Kit pages and widgets. The model is EmDash's; the hooks and capabilities are the CRM's own (`entry:*`, `entries:*`). As in EmDash, subscribing to a hook takes the capability to read what it carries. Icons are Phosphor names, any of them: the app loads one it does not ship on first use.

A plugin extends the app in five places: pages, dashboard widgets, panels on an entry's page and actions on it, all drawn from Block Kit its `admin` route returns, and alerts at the top of an entry's page, short warnings the host validates itself. For panels and actions the host loads the entry itself and hands it to the plugin as `ctx.ui`, as EmDash does for its editor panels. A plugin can also bring collections and fields (`schema:write`), created on install and owned by it until it is uninstalled.

Entry pages open to read; editing is a separate mode with the same form for every collection. How a page reads is the collection's `layout`, set in the app's settings: the fields shown large at the top, and where each plugin panel goes. A customer's page is the CRM's centre and reads differently from the rest: plugin alerts first (an outage where they live, an overdue balance), then a timeline, then one tab per group of their collections. A timeline can be on any collection's pages. `layout.timeline` lists the collections it shows, how their entries lead to the page (a reference field, the customer they belong to, or one of those by way of an entry in between) and which date places them; customers have one from the start, of everything they own. It reads the directory's index only, so the directory indexes every reference field. Nothing records a path's history: when the entry in between points elsewhere, what leads through it moves too. The layout lives in `_crm_collections.layout` and is not part of the schema version, so changing it never wakes a customer's database.

- Plugins run in the WorkspaceDO, which sees every write, so hooks need no code in customers' objects.
- A sandboxed plugin reaches the host only through its `BRIDGE` binding, whose props (which plugin) the host sets, and every call must carry an invocation id the host issued and still holds.
