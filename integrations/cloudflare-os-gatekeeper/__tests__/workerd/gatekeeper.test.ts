// A binding's session: each read and the CRM it reports, collection narrowing on every call, each
// write queued and nothing sent until it is applied, and a change made since refusing it.

import { afterEach, describe, expect, it, vi } from "vitest";
import { subresourceId } from "../../src/workspace";
import { ADMIN, FakeCrm, HOST, MEMBER, VIEWER, bound, failure, hooks, seedAccount, unwrap } from "./fake-crm";
import type { Step } from "./worker";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("reads", () => {
  it("returns what the CRM holds, each reporting the CRM it came from", async () => {
    const b = await bound();
    const ana = b.crm.entry("customers", { name: "Ana" });
    const invoice = b.crm.entry("invoices", { number: "INV-1" }, ana.id);
    const reads: [Step, unknown][] = [
      [["listCollections"], [{ slug: "customers" }, { slug: "invoices", description: "What they owe" }]],
      [["getCollection", "invoices"], { slug: "invoices", titleField: "number", filterable: ["state"] }],
      [["getSettings"], { currency: "EUR", locale: "pt-PT" }],
      [["listEntries", "invoices", { customerId: ana.id }], { items: [{ id: invoice.id }], total: 1 }],
      [["getEntry", "customers", ana.id], { id: ana.id, title: "Ana", version: 1 }],
      [["getEntryWithRelated", "customers", ana.id], { id: ana.id, related: { invoices: { items: [{ id: invoice.id }], total: 1 } } }],
      [["search", "inv"], [{ id: invoice.id, collection: "invoices" }]],
      [["getTimeline", ana.id], { items: [{ entry: { id: ana.id } }, { entry: { id: invoice.id } }], more: false }],
      [["getDashboard"], { counts: { customers: 2 } }],
    ];
    for (const [step, expected] of reads) expect(await b.run(step), step[0]).toMatchObject(expected as object);
    const { observations, submitted } = await b.log();
    expect(observations.map(o => o.subresources)).toEqual(reads.map(() => [subresourceId(HOST)]));
    expect(submitted).toEqual([]);
  });

  it("reports the CRM's own refusal", async () => {
    const b = await bound();
    expect(await b.attempt(["getEntry", "customers", "01NOPE"])).toMatch(/Entry not found \(NOT_FOUND\)/);
    expect((await b.log()).observations).toEqual([]);
  });
});

describe("a binding to one collection", () => {
  it("refuses every other collection, and what reads across them", async () => {
    const b = await bound({ collection: "customers" });
    const ana = b.crm.entry("customers", { name: "Ana" });
    const invoice = b.crm.entry("invoices", { number: "INV-1" }, ana.id);
    for (const step of [
      ["listEntries", "invoices"], ["getEntry", "invoices", invoice.id], ["getCollection", "invoices"],
      ["search", "x", { collections: ["invoices"] }], ["getEntryWithRelated", "customers", ana.id], ["getTimeline", ana.id], ["getDashboard"],
      ["listPluginTools"], ["callPluginTool", "loyalty__ending_soon", {}],
      ["createEntry", "invoices", { data: {}, customerId: ana.id }], ["updateEntry", "invoices", invoice.id, { data: { number: "x" } }],
      ["trashEntry", "invoices", invoice.id], ["restoreEntry", "invoices", invoice.id],
    ] as Step[]) {
      expect(await b.attempt(step), JSON.stringify(step)).toMatch(/covers only the "customers" collection/);
    }
    expect(await b.run(["listCollections"])).toMatchObject([{ slug: "customers" }]);
    expect((await b.log()).submitted).toEqual([]);
  });

  it("drops search hits outside the collection, whatever the CRM returns", async () => {
    const b = await bound({ collection: "customers" });
    const ana = b.crm.entry("customers", { name: "Ana" });
    b.crm.entry("invoices", { number: "Ana-1" }, ana.id);
    expect(await b.run(["search", "ana"])).toMatchObject([{ id: ana.id }]);
  });
});

describe("writes", () => {
  it("queues a new entry, naming its customer, and creates it only when applied", async () => {
    const b = await bound();
    const ana = b.crm.entry("customers", { name: "Ana" });
    await b.run(["createEntry", "invoices", { data: { number: "INV-1" }, customerId: ana.id }]);
    expect(b.crm.writes).toEqual([]);
    const { actionId, description } = await b.last();
    expect(description).toMatchObject({
      title: 'Create an entry in invoices for "Ana"', autoApprovable: true, actionKind: { tag: "edit-entries" }, awaitDecision: true,
      descriptionIsComplete: true,
    });
    unwrap(await b.apply(actionId));
    expect(b.crm.writes).toEqual([{ name: "entries_create", args: { collection: "invoices", data: { number: "INV-1" }, customerId: ana.id } }]);
  });

  it("says a create may have happened when the answer is lost, and does not repeat it", async () => {
    const b = await bound();
    await b.run(["createEntry", "customers", { data: { name: "Rui" } }]);
    const { actionId } = await b.last();
    b.crm.loseNextWrite = true;
    expect(failure(await b.apply(actionId))).toMatch(/may or may not have happened/);
    await b.apply(actionId);
    expect(b.crm.writes).toHaveLength(1);
  });

  it("shows before and after, and saves with the version read when queued", async () => {
    const b = await bound();
    const ana = b.crm.entry("customers", { name: "Ana", email: "old@example.com" });
    await b.run(["updateEntry", "customers", ana.id, { data: { email: "new@example.com" } }]);
    const { actionId, description } = await b.last();
    expect(description.fields).toContainEqual({ label: "email (before)", kind: "json", value: '"old@example.com"' });
    expect(description.fields).toContainEqual({ label: "email (after)", kind: "json", value: '"new@example.com"' });
    unwrap(await b.apply(actionId));
    expect(b.crm.writes[0].args).toMatchObject({ version: 1, data: { email: "new@example.com" } });
    expect(ana.data).toEqual({ name: "Ana", email: "new@example.com" });
  });

  it("applies edits queued together on one entry, one after the other", async () => {
    const b = await bound();
    const ana = b.crm.entry("customers", { name: "Ana" });
    await b.run(["updateEntry", "customers", ana.id, { data: { email: "a@example.com" } }],
      ["updateEntry", "customers", ana.id, { data: { name: "Ana Reis" } }], ["trashEntry", "customers", ana.id]);
    for (const { actionId } of (await b.log()).submitted) unwrap(await b.apply(actionId));
    expect(ana.data).toEqual({ name: "Ana Reis", email: "a@example.com" });
    expect(ana.deletedAt).not.toBeNull();
  });

  it("refuses an edit or a trashing when someone else changed the entry since, even after an own edit", async () => {
    const b = await bound();
    const ana = b.crm.entry("customers", { name: "Ana" });
    await b.run(["updateEntry", "customers", ana.id, { data: { email: "a@example.com" } }],
      ["updateEntry", "customers", ana.id, { data: { email: "b@example.com" } }], ["trashEntry", "customers", ana.id]);
    const [first, second, trash] = (await b.log()).submitted;
    unwrap(await b.apply(first.actionId));
    b.crm.touch(ana, { data: { name: "Ana Maria" } });
    expect(failure(await b.apply(second.actionId))).toMatch(/changed in the CRM after this was queued/);
    expect(failure(await b.apply(trash.actionId))).toMatch(/changed in the CRM after this was queued/);
    expect(ana).toMatchObject({ data: { name: "Ana Maria" }, deletedAt: null });
  });

  it("trashes only by hand, and restores", async () => {
    const b = await bound();
    const ana = b.crm.entry("customers", { name: "Ana" });
    await b.run(["trashEntry", "customers", ana.id]);
    const trash = await b.last();
    expect(trash.description).toMatchObject({ autoApprovable: false, title: 'Move "Ana" to the trash' });
    unwrap(await b.apply(trash.actionId));
    await b.run(["restoreEntry", "customers", ana.id]);
    const restore = await b.last();
    expect(restore.description).toMatchObject({ autoApprovable: true, title: 'Restore "Ana"' });
    unwrap(await b.apply(restore.actionId));
    expect(ana.deletedAt).toBeNull();
    expect(unwrap(await hooks().autoApprovable(b.name, b.props))).toEqual([{ tag: "edit-entries", label: "Create, edit and restore entries" }]);
  });

  it("sends nothing for a rejected write", async () => {
    const b = await bound();
    await b.run(["createEntry", "customers", { data: { name: "No" } }]);
    const { actionId } = await b.last();
    unwrap(await b.reject(actionId));
    await b.apply(actionId);
    expect(b.crm.writes).toEqual([]);
  });

  it("tells the approver what the CRM found wrong", async () => {
    const b = await bound();
    await b.run(["createEntry", "invoices", { data: { number: "INV-1" } }]);
    expect(failure(await b.apply((await b.last()).actionId))).toMatch(/was not applied: .*customerId: Required \(VALIDATION_ERROR\)/);
  });

  it("refuses at once on a read-only connection, and when applied for a viewer", async () => {
    const readOnly = await bound({ scope: "read" });
    expect(await readOnly.attempt(["createEntry", "customers", { data: { name: "x" } }])).toMatch(/approved for reading only/);
    const viewer = await bound({ user: VIEWER });
    await viewer.run(["createEntry", "customers", { data: { name: "x" } }]);
    expect(failure(await viewer.apply((await viewer.last()).actionId))).toMatch(/needs the member role/);
  });
});

/** A binding that may change the structure, by an admin who allowed it. */
const managing = (collection?: string) => bound({ access: "manage", scope: "schema", user: ADMIN, ...(collection ? { collection } : {}) });
const VISITS = { slug: "visits", label: "Visits", labelSingular: "Visit", titleField: "place",
  fields: [{ slug: "place", label: "Place", type: "text", required: true }, { slug: "kind", label: "Kind", type: "select", options: ["Call", "Visit"] }] };
/** One valid call of every method above the "edit" level. */
const STRUCTURE: Step[] = [
  ["createCollection", VISITS], ["updateCollection", "invoices", { label: "Bills" }], ["reorderCollections", ["invoices", "customers"]],
  ["deleteCollection", "invoices"], ["updateSettings", { currency: "USD" }], ["addFields", "invoices", [{ slug: "total", label: "Total", type: "money" }]],
  ["updateField", "invoices", "state", { label: "Status" }], ["reorderFields", "invoices", ["state", "number"]], ["deleteField", "invoices", "state"],
  ["deleteEntry", "invoices", "01TRASHED"],
];

describe("levels", () => {
  it("let a binding do no more than was chosen for it, whatever its connection allows", async () => {
    const edit = await bound({ scope: "schema", user: ADMIN });
    for (const step of STRUCTURE) expect(await edit.attempt(step), step[0]).toMatch(/may not change the CRM's structure/);
    const read = await bound({ access: "read", scope: "schema", user: ADMIN });
    const ana = read.crm.entry("customers", { name: "Ana" });
    for (const step of [["createEntry", "customers", { data: { name: "x" } }], ["updateEntry", "customers", ana.id, { data: { name: "x" } }],
      ["trashEntry", "customers", ana.id], ["restoreEntry", "customers", ana.id], ["callPluginTool", "multibanco__create_reference", {}], ...STRUCTURE] as Step[]) {
      expect(await read.attempt(step), step[0]).toMatch(/only reads the CRM|may not change the CRM's structure/);
    }
    for (const b of [edit, read]) expect((await b.log()).submitted).toEqual([]);
    expect(await read.run(["getEntry", "customers", ana.id])).toMatchObject({ title: "Ana" });
  });

  it("need the connection to allow them too, and the person's role when applied", async () => {
    const narrow = await bound({ access: "manage" });
    expect(await narrow.attempt(["addFields", "invoices", [{ slug: "total", label: "Total", type: "money" }]])).toMatch(/not approved for changing the CRM's structure/);
    const member = await bound({ access: "manage", scope: "schema", user: MEMBER });
    await member.run(["updateField", "invoices", "state", { label: "Status" }]);
    expect(failure(await member.apply((await member.last()).actionId))).toMatch(/needs the admin role/);
  });

  it("offer automatic approval only for what the binding can do", async () => {
    const tags = async (b: Awaited<ReturnType<typeof bound>>) =>
      (unwrap(await hooks().autoApprovable(b.name, b.props)) as { tag: string }[]).map(kind => kind.tag);
    expect(await tags(await bound({ access: "read" }))).toEqual([]);
    expect(await tags(await managing())).toEqual(["edit-entries", "manage-structure"]);
  });
});

describe("the structure", () => {
  it("queues every change, sends nothing until it is applied, and never auto-approves a deletion or the settings", async () => {
    const auto: Record<string, boolean> = {};
    for (const step of STRUCTURE) {
      const b = await managing();
      b.crm.entries.set("01TRASHED", { ...b.crm.entry("invoices", { number: "INV-1" }), id: "01TRASHED", deletedAt: "2026-01-01" });
      const target = step[0] === "deleteCollection" ? [...step, { deleteEntries: true }] as Step : step;
      await b.run(target);
      expect(b.crm.writes, step[0]).toEqual([]);
      const { actionId, description } = await b.last();
      expect(description).toMatchObject({ awaitDecision: true, descriptionIsComplete: true });
      auto[step[0]] = description.autoApprovable === true;
      unwrap(await b.apply(actionId));
      expect(b.crm.writes.length, step[0]).toBeGreaterThan(0);
    }
    expect(auto).toEqual({ createCollection: true, updateCollection: true, reorderCollections: true, deleteCollection: false, updateSettings: false,
      addFields: true, updateField: true, reorderFields: true, deleteField: false, deleteEntry: false });
  });

  it("creates a collection with its fields in one approval", async () => {
    const b = await managing();
    await b.run(["createCollection", VISITS]);
    expect((await b.log()).submitted).toHaveLength(1);
    unwrap(await b.apply((await b.last()).actionId));
    expect(await b.run(["getCollection", "visits"])).toMatchObject({
      label: "Visits", scope: "child", titleField: "place", fields: [{ slug: "place", required: true }, { slug: "kind", options: ["Call", "Visit"] }],
    });
  });

  it("says what was created when a later field is refused, and does not repeat it", async () => {
    const b = await managing();
    await b.run(["createCollection", { ...VISITS, fields: [VISITS.fields[0], { slug: "kind", label: "Kind", type: "select" }] }]);
    const { actionId } = await b.last();
    expect(failure(await b.apply(actionId))).toMatch(/Creating the field kind was not applied.*Already created, and kept: the collection visits, the field place\. Check/);
    await b.apply(actionId);
    expect(b.crm.writes).toHaveLength(3);
  });

  it("shows a field before and after, and refuses when it changed since", async () => {
    const b = await managing();
    const state = b.crm.collections[1].fields[1];
    await b.run(["updateField", "invoices", "state", { label: "Status", required: true }]);
    const { actionId, description } = await b.last();
    expect(description.fields).toContainEqual({ label: "label (before)", kind: "json", value: '"state"' });
    expect(description.fields).toContainEqual({ label: "label (after)", kind: "json", value: '"Status"' });
    state.label = "Situation";
    expect(failure(await b.apply(actionId))).toMatch(/label changed in the CRM after this was queued/);
    expect(state).toMatchObject({ label: "Situation", required: false });
  });

  it("deletes a collection with entries only when told to, and not when it gained some since", async () => {
    const b = await managing();
    const first = b.crm.entry("invoices", { number: "INV-1" });
    b.crm.touch(b.crm.entry("invoices", { number: "INV-2" }), { deletedAt: "2026-01-01" });
    expect(await b.attempt(["deleteCollection", "invoices"])).toMatch(/has 2 entries, the trash included/);
    await b.run(["deleteCollection", "invoices", { deleteEntries: true }]);
    const { actionId, description } = await b.last();
    expect(description.title).toBe('Delete the collection "Invoices" and its 2 entries for good');
    // One gone and another created: as many as before, but not the ones the approver was told of.
    b.crm.entries.delete(first.id);
    b.crm.entry("invoices", { number: "INV-3" });
    expect(failure(await b.apply(actionId))).toMatch(/gained entries after this was queued, and has 2 entries now/);
    expect(b.crm.collections).toHaveLength(2);
  });

  it("deletes for good only what is in the trash, still when applied", async () => {
    const b = await managing();
    const ana = b.crm.entry("customers", { name: "Ana" });
    expect(await b.attempt(["deleteEntry", "customers", ana.id])).toMatch(/Only an entry in the trash/);
    b.crm.touch(ana, { deletedAt: "2026-01-01" });
    await b.run(["deleteEntry", "customers", ana.id]);
    const { actionId, description } = await b.last();
    expect(description).toMatchObject({ title: 'Delete "Ana" for good', description: expect.stringMatching(/everything they have/) });
    b.crm.touch(ana, { deletedAt: null });
    expect(failure(await b.apply(actionId))).toMatch(/taken out of the trash/);
    expect(b.crm.entries.has(ana.id)).toBe(true);
  });

  it("covers only the fields of a binding to one collection", async () => {
    const b = await managing("customers");
    const ana = b.crm.entry("customers", { name: "Ana" });
    b.crm.touch(ana, { deletedAt: "2026-01-01" });
    for (const step of [...STRUCTURE, ["updateCollection", "customers", { label: "People" }], ["deleteEntry", "customers", ana.id]] as Step[]) {
      expect(await b.attempt(step), JSON.stringify(step)).toMatch(/covers only the "customers" collection/);
    }
    await b.run(["addFields", "customers", [{ slug: "vat", label: "VAT", type: "text" }]]);
    unwrap(await b.apply((await b.last()).actionId));
    expect(b.crm.collections[0].fields.map(f => f.slug)).toEqual(["name", "email", "vat"]);
  });

  it("refuses at once what the approver could not see or the CRM would not check", async () => {
    const b = await managing();
    for (const [step, message] of [
      [["updateField", "invoices", "state", { slug: "x", label: "y" }], /slug/],
      [["updateField", "invoices", "state", {}], /must change at least one/],
      [["updateField", "invoices", "nope", { label: "y" }], /has no field "nope"/],
      [["addFields", "invoices", [{ slug: "Bad-Slug", label: "x", type: "text" }]], /not a CRM field slug/],
      [["addFields", "invoices", [{ slug: "state", label: "x", type: "text" }]], /already has a field/],
      [["createCollection", { ...VISITS, titleField: "nope" }], /not one of input\.fields/],
      [["createCollection", { ...VISITS, slug: "invoices" }], /already has a collection/],
      [["reorderFields", "invoices", ["state"]], /must name each of these once: number, state/],
    ] as [Step, RegExp][]) expect(await b.attempt(step), JSON.stringify(step)).toMatch(message);
    expect((await b.log()).submitted).toEqual([]);
  });
});

describe("plugins' tools", () => {
  it("lists only plugins' tools, taking one that does not say it reads for a write", async () => {
    const b = await bound();
    const tools = await b.run(["listPluginTools"]) as { name: string; effect: string }[];
    expect(tools.map(tool => [tool.name, tool.effect])).toEqual([["loyalty__ending_soon", "read"],
      ["multibanco__create_reference", "write"], ["cleaner__purge", "destructive"], ["vague__tool", "write"]]);
  });

  it("answers a reading tool at once, reporting the CRM", async () => {
    const b = await bound({ user: VIEWER, scope: "read" });
    expect(await b.run(["callPluginTool", "loyalty__ending_soon", { days: 30 }])).toEqual({ contracts: ["C-1"], days: 30 });
    const { observations, submitted } = await b.log();
    expect(observations.map(o => o.subresources)).toEqual([[subresourceId(HOST)]]);
    expect(submitted).toEqual([]);
  });

  it("queues every other, never to be auto-approved, and runs it only when applied", async () => {
    const b = await bound();
    for (const [name, title] of [["multibanco__create_reference", "Run plugin tool multibanco__create_reference"],
      ["cleaner__purge", "Run destructive plugin tool cleaner__purge"], ["vague__tool", "Run plugin tool vague__tool"]]) {
      expect(await b.run(["callPluginTool", name, { invoiceId: "I1" }])).toBeNull();
      const { actionId, description } = await b.last();
      expect(description).toMatchObject({ title, autoApprovable: false, awaitDecision: true, actionKind: { tag: "plugin-tools" } });
      expect(JSON.stringify(description)).toContain("I1");
      expect(b.crm.writes).toEqual([]);
      unwrap(await b.apply(actionId));
      expect(b.crm.writes.splice(0)).toEqual([{ name, args: { invoiceId: "I1" } }]);
    }
  });

  it("refuses the CRM's own tools, and those this connection may not use", async () => {
    const b = await bound();
    for (const name of ["entries_trash", "plugin_uninstall", "a__b c", ""]) {
      expect(await b.attempt(["callPluginTool", name, {}]), name).toMatch(/must be a plugin tool's/);
    }
    const readOnly = await bound({ scope: "read" });
    expect(await readOnly.attempt(["callPluginTool", "multibanco__create_reference", {}])).toMatch(/offers no tool/);
    expect((await b.log()).submitted).toEqual([]);
  });

  it("says a failed run may have changed something, and does not repeat it", async () => {
    const b = await bound();
    await b.run(["callPluginTool", "multibanco__create_reference", {}]);
    const { actionId } = await b.last();
    b.crm.pluginFailure = "PLUGIN_TIMEOUT: multibanco timed out";
    expect(failure(await b.apply(actionId))).toMatch(/timed out.*may have changed something/);
    await b.apply(actionId);
    expect(b.crm.writes).toHaveLength(1);
  });

  it("says a tool was not run when its plugin was turned off meanwhile", async () => {
    const b = await bound();
    await b.run(["callPluginTool", "multibanco__create_reference", {}]);
    b.crm.pluginsOn = false;
    expect(failure(await b.apply((await b.last()).actionId))).toMatch(/was not run/);
    expect(b.crm.writes).toEqual([]);
  });
});

describe("a binding", () => {
  it("describes itself by host and collection", async () => {
    const b = await bound({ collection: "invoices" });
    expect(unwrap(await hooks().describe(b.name, b.props))).toMatchObject({
      snippet: expect.stringMatching(/read and edit entries/), url: "https://crm.example.com/c/invoices", title: "crm.example.com: invoices", tsType: "TheCrm", suggestedBindingName: "CRM_COLLECTION",
    });
    const manage = await managing();
    expect(unwrap(await hooks().describe(manage.name, manage.props))).toMatchObject({ url: "https://crm.example.com/?access=manage" });
  });

  it("lets a collaborator see its reads only with a working connection to the same CRM", async () => {
    const b = await bound();
    const viewer = await seedAccount(b.crm, VIEWER, { scope: "read" });
    const id = subresourceId(HOST);
    const observers = [{ id: "member", userObjectId: await seedAccount(b.crm, MEMBER) }, { id: "viewer", userObjectId: viewer }];
    expect(unwrap(await hooks().verifyObserverAccess(b.name, b.props, observers, [id]))).toEqual({ allowedObserverIds: ["member", "viewer"] });

    const { runInDurableObject } = await import("cloudflare:test");
    const { accountStub } = await import("./fake-crm");
    await runInDurableObject(accountStub(viewer), async (_instance, state) => {
      const grant = state.storage.kv.get<Record<string, unknown>>("credentials")!;
      state.storage.kv.put("credentials", { ...grant, origin: "https://other.example.com" });
    });
    expect(unwrap(await hooks().verifyObserverAccess(b.name, b.props, observers, [id]))).toEqual({ allowedObserverIds: ["member"] });
    expect(failure(await hooks().verifyObserverAccess(b.name, b.props, [], [subresourceId("other.example.com")]))).toMatch(/another CRM/);
  });
});

it("fakes only the CRM", async () => {
  new FakeCrm().install();
  await expect(fetch("https://elsewhere.example.org")).rejects.toThrow(/unexpected request/);
});
