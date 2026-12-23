# the-crm Gatekeeper

> **This is a copy.** The Gatekeeper is developed and deployed from a
> [Cloudflare OS](https://github.com/cloudflare/cloudflare-os) deployment repository, and copied here so
> that it can be read and reused next to the API it depends on. It is not part of this repository's
> build, and does not build on its own: it needs Cloudflare OS's shared packages.
>
> To use it, put this folder at `packages/gatekeeper-the-crm` of a repository made from
> [cloudflare-os-starter](https://github.com/cloudflare/cloudflare-os-starter), which has Cloudflare OS
> at `cloudflare-os/`. Two generated parts are left out: `src/generated/` (`vp run build:configurator`)
> and `worker-configuration.d.ts` (`wrangler types`).

Connects a [the-crm](https://github.com/corrreia/the-crm) workspace to Cloudflare OS, as the person's
own CRM account. Agents look up customers and what belongs to them (contacts, contracts,
subscriptions, invoices, notes and any collection the workspace added), and create, edit, trash and
restore entries once a human approves. They read the documents entries hold, and attach and remove
them the same way. They can also use the tools of the CRM's plugins and, where a
person allows it, change the CRM's collections, fields and settings.

Requests go from this Worker to the CRM the user connected, and nowhere else.

## Setup

There is nothing to register and no secret to set. Add `"thecrm"` to a client's `gatekeepers` and
deploy it with `--only thecrm,workshop,router`. To connect, a user pastes their CRM's address
(`https://crm.example.com`), signs in to it, and picks what Cloudflare OS may do there: read, also
write, or, for an admin, also change the structure. The CRM must be served over https on a public address.

**A CRM behind Cloudflare Access** turns this Worker away until these paths are public in Access,
as the CRM's own README says for apps with OAuth:

- `/api/connect/*`
- `/api/oauth/register`, `/api/oauth/token`, `/api/oauth/revoke`

The CRM checks the token on each itself. Leave `/oauth/authorize` and `/api/oauth/authorize` behind
Access: that is where the person proves who they are. Until the paths are public, the connect form
says so.

## How it talks to the CRM

Every operation is one request to the CRM's HTTP API under `/api/connect` (`src/crm-api.ts`), the part
of it that takes OAuth connections, with that person's permissions, validation and hooks. The CRM's MCP
server is not used: it is one tool that runs code, where nobody could decide on each change.

It asks for the CRM's `schema` scope, which covers entries, collections, fields and settings, and
never for `admin`. People, invites, tokens, email settings and installing plugins are left out on
purpose: an agent misled by what it reads must not be able to let someone into the CRM. The CRM
serves none of them under `/api/connect` either.

This Worker registers a new public OAuth client for every connect (RFC 7591, PKCE S256). The CRM
forgets clients nobody approved after a day, so a stored one would fail later, on the CRM's page.
Access tokens live an hour; a refresh replaces both tokens. A connection lasts 90 days from its last
refresh.

## Roles

| CRM role | Can |
| --- | --- |
| Viewer | read everything |
| Member | also create, edit, trash and restore entries, and attach and remove their files |
| Manager | also delete entries for good |
| Admin | also change collections, fields and settings |

A change beyond what the connection was approved for is refused at once. One the person's role does not
allow is refused when it is applied, and the approver is told why.

## Resources

- `https://<crm>/`: the whole CRM.
- `https://<crm>/c/<collection>`: one collection. Every call is limited to it, and what reads across
  collections (related entries, a customer's timeline, the dashboard, plugins' tools) is refused.

Either takes a level, `?access=read|edit|manage`, each including the ones before it:

| Level | Agents may |
| --- | --- |
| `read` | read entries, the structure and the settings |
| `edit` | also create, edit, trash and restore entries, attach and remove their files, and use plugins' tools |
| `manage` | also change collections, fields and settings, and delete entries for good |

Without one it is `edit`, so bindings made before there were levels gained nothing. `manage` on one
collection covers its fields only, and not deleting customers for good, which reaches everything they
have. The level is the binding's own limit; the scope the person approved and their role in the CRM
still apply.

The pickers live in `src/configurator/`, their server side in `src/configurators.ts`, and
`vp run build:configurator` regenerates `src/generated/`, which is committed.

## Approvals

Every write waits for a decision. "Create, edit and restore entries" can be auto-approved once a user
enables it, and so can "Create and edit collections and fields". Moving to the trash never can: a
customer in the trash hides everything they have. Neither can deleting a collection, a field or an
entry for good, or changing the settings.

An edit captures the entry's `version` when queued, and the card shows each changed field before and
after. If the entry changed in the CRM meanwhile, applying refuses. The binding's own edits are the
exception: several queued on one entry apply in turn, since each applied one records the version step
it made (`src/versions.ts`, kept a week, the last 20 per entry). The CRM takes no version for
trashing, so that compares it just before, which leaves an instant in which an edit can slip in.

The CRM keeps no version of its structure, so a change to a collection, a field or the settings
carries what it replaces, and is refused if that is no longer so. A collection is created with its
fields in one approval, but the CRM takes them one by one: if one is refused, the approver is told what
was already created, which stays. A collection with entries is deleted only when the agent says so
explicitly, and not if it gained entries since. An entry must be in the trash to be deleted for good.

A create whose answer is lost is reported as "may or may not have happened", and is never repeated.

## Files

A `file` field holds a list of documents, which the CRM keeps apart from the entry. `readFile()` gives
one's bytes, up to 25 MB, through its entry. `attachFiles()` adds up to 20 files, 25 MB together. Their
bytes wait for the decision in the binding's own storage, up to 256 MB in all, and reach the CRM only
when it is approved: the CRM deletes an upload that no entry is saved with within a day. The card shows
each file's name, type, size and digest, not what is in it.

Attaching can be auto-approved, as its own rule. Removing never can, since the CRM deletes the file for
good, so `updateEntry()` refuses `file` fields: replacing a list there would remove files under the rule
for edits. Both change the list as it is when applied, so files added meanwhile stay.

## Plugins

`listPluginTools()` and `callPluginTool()` reach the tools of whatever plugins are on, so a new plugin
needs no change here. The CRM names them `<plugin>__<tool>`, and only such names are accepted, so none
of the CRM's own tools can be called this way.

The CRM says what each tool does, and it is asked on every call. It marks a tool as reading only when
its route needs no more than `entries:read`; that one runs at once and its answer is an observation.
Every other tool waits for approval, can never be auto-approved, and returns nothing to the agent. The
card shows the tool, the plugin's own description and the input, but no before and after: only the
plugin knows what it changes. A tool that fails is reported as possibly having changed something,
unless the CRM never ran it, and is never repeated.

## Collaborators

A collaborator may see what a binding read only with a working connection of their own to the same
CRM. Every role there reads every entry, so that is the whole check; if the CRM ever limits what a
person may read, `subresourceId` in `src/workspace.ts` must name what was disclosed instead.

## Limits

- No change notifications: the CRM pushes nothing to a connection, and this does not poll.
- The CRM tells a connection nothing of whose it is, so it is pinned to its CRM, not to a person.
- Nothing is simulated: a write returns no id, so find a new entry by searching once it is applied.
