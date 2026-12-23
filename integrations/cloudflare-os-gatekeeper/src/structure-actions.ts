// The writes of a "manage" binding: collections, fields and settings, and deleting entries for good.
// Declared like those in actions.ts, into the same set.
//
// The CRM keeps no version of its structure, so a change carries what it replaces as read when
// queued. Applying reads it again: a value someone else changed meanwhile refuses the change, and one
// that is already as asked makes it done, so a repeat after a lost answer is harmless.

import { ActionApplyError, ActionOutcomeUnknownError, type ActionDefinition } from "@gadgets/gatekeeper-kit/actions";
import { buildDescription, sanitizeTitle } from "@gadgets/gatekeeper-kit/action-description";
import type { CrmActionHost } from "./actions";
import { CrmError, type CrmApi } from "./crm-api";
import { refusal } from "./refusal";
import type { CollectionInput, CollectionPatch, FieldInput, FieldPatch, SettingsPatch } from "./types";

type Values = Record<string, unknown>;

/** What a collection held when read, the trash included: how many entries, and when the newest was created. */
export type Contents = { entries: number; newest: string };

export type StructureKinds = {
  createCollection: { input: CollectionInput };
  updateCollection: { collection: string; label: string; patch: CollectionPatch; before: Values };
  reorderCollections: { slugs: string[]; before: string[] };
  deleteCollection: { collection: string; label: string; deleteEntries: boolean } & Contents;
  addFields: { collection: string; label: string; fields: FieldInput[] };
  updateField: { collection: string; field: string; label: string; patch: FieldPatch; before: Values };
  reorderFields: { collection: string; label: string; fields: string[]; before: string[] };
  deleteField: { collection: string; field: string; label: string; type: string; entries: number };
  updateSettings: { patch: SettingsPatch; before: Values };
  /** Always one in the trash. */
  deleteEntry: { collection: string; id: string; title?: string };
};

type Definitions = { [K in keyof StructureKinds]: ActionDefinition<StructureKinds[K], CrmActionHost> };

const STRUCTURE = { tag: "manage-structure", label: "Create and edit collections and fields" } as const;
const DELETE_STRUCTURE = { tag: "delete-structure", label: "Delete collections and fields" } as const;
const SETTINGS = { tag: "change-settings", label: "Change the CRM's settings" } as const;
const DELETE_ENTRIES = { tag: "delete-entries", label: "Delete entries for good" } as const;

const ADMIN = "the admin role, and a connection approved for changing the structure";
const MANAGER = "the manager role or above";

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Picks from `current` the values `patch` replaces, for the approver and for the check on applying. */
export function replaced(current: object, patch: object): Values {
  return Object.fromEntries(Object.keys(patch).map(key => [key, (current as Values)[key] ?? null]));
}

/** Whether `patch` is still to be made. Throws when what it replaces is no longer what the approver saw. */
function pending(what: string, current: object, before: Values, patch: object): boolean {
  const now = current as Values;
  const changes = Object.entries(patch);
  if (changes.every(([key, after]) => same(now[key], after))) return false;
  const moved = changes.map(([key]) => key).filter(key => !same(now[key], before[key]));
  if (moved.length === 0) return true;
  throw new ActionApplyError(`${what} was not applied: ${moved.join(", ")} changed in the CRM after this was queued. ` +
    "Read it again and ask for the change against what it is now.");
}

/** Runs a change, telling the approver why when the CRM refuses it. */
async function applying(host: CrmActionHost, what: string, needs: string, op: (api: CrmApi) => Promise<void>): Promise<void> {
  try {
    await host.write(op);
  } catch (error) {
    throw refusal(error, what, needs);
  }
}

/**
 * Runs the steps of a change the CRM takes one by one, and has no way to take together. A failure
 * says what was made before it, and nothing is repeated.
 */
async function applyingSteps(host: CrmActionHost, what: string,
                             steps: { name: string; run(api: CrmApi): Promise<void> }[]): Promise<void> {
  const made: string[] = [];
  for (const { name, run } of steps) {
    try {
      await host.write(run);
    } catch (error) {
      const refused = refusal(error, made.length ? `Creating ${name}` : what, ADMIN);
      const definite = refused instanceof ActionApplyError;
      if (definite && made.length === 0) throw refused;
      const message = (refused as Error)?.message ?? String(refused);
      throw new ActionOutcomeUnknownError(
        (definite ? message : `Creating ${name} may or may not have happened: ${message}`) +
        (made.length ? `. Already created, and kept: ${made.join(", ")}` : "") + ". Check the CRM before asking again.");
    }
    made.push(name);
  }
}

function describeChanges(described: ReturnType<typeof buildDescription>, before: Values, patch: object): void {
  for (const [key, after] of Object.entries(patch)) {
    described.json(`${key} (before)`, before[key] ?? null);
    described.json(`${key} (after)`, after ?? null);
  }
}

const counted = (n: number) => `${n} ${n === 1 ? "entry" : "entries"}`;

/** Reads what a collection holds. */
export async function contentsOf(api: CrmApi, collection: string): Promise<Contents> {
  const latest = { limit: 1, sort: "createdAt", order: "desc" };
  const pages = [await api.listEntries(collection, latest), await api.listEntries(collection, { ...latest, trash: true })];
  return {
    entries: pages.reduce((n, page) => n + page.total, 0),
    newest: pages.map(page => page.items[0]?.createdAt ?? "").reduce((a, b) => (a > b ? a : b)),
  };
}

/** Whether an entry exists outside the trash: the CRM answers for one in it as if there were none. */
export async function isLive(api: CrmApi, collection: string, id: string): Promise<boolean> {
  try {
    await api.getEntry(collection, id);
    return true;
  } catch (error) {
    if (error instanceof CrmError && error.status === 404) return false;
    throw error;
  }
}

export const structureActions: Definitions = {
  createCollection: {
    kind: STRUCTURE,
    autoApprovable: true,
    delivery: "await-decision",
    claimBeforeApply: true,
    describe: ({ input }, host) => {
      const { fields, slug, label, scope, ...rest } = input;
      const described = buildDescription(`Create a collection in the CRM, with ${fields.length === 1 ? "one field" : `${fields.length} fields`}. ` +
        "Everyone who uses the CRM sees it at once.")
        .inline("CRM", host.origin)
        .inline("Collection", slug)
        .inline("Name", label)
        .inline("Entries belong to", scope === "global" ? "the whole workspace" : "a customer");
      for (const [key, value] of Object.entries(rest)) described.json(key, value);
      described.json("Fields", fields);
      return { title: sanitizeTitle(`Create the collection "${label}"`), ...described.finish(), implementsRevert: false };
    },
    apply: async ({ input }, host) => {
      const { fields, ...collection } = input;
      await applyingSteps(host, `Creating the collection ${input.slug}`, [
        { name: `the collection ${input.slug}`, run: api => api.createCollection(collection) },
        ...fields.map(field => ({ name: `the field ${field.slug}`, run: (api: CrmApi) => api.addField(input.slug, field) })),
      ]);
    },
  },

  updateCollection: {
    kind: STRUCTURE,
    autoApprovable: true,
    delivery: "await-decision",
    describe: (p, host) => {
      const described = buildDescription("Change this collection of the CRM. Its entries keep their values.")
        .inline("CRM", host.origin)
        .inline("Collection", p.collection)
        .inline("Name", p.label);
      describeChanges(described, p.before, p.patch);
      return { title: sanitizeTitle(`Edit the collection "${p.label}"`), ...described.finish(), implementsRevert: false };
    },
    apply: async (p, host) => {
      const what = `Editing the collection ${p.collection}`;
      await applying(host, what, ADMIN, async api => {
        if (pending(what, await api.getCollection(p.collection), p.before, p.patch)) await api.updateCollection(p.collection, p.patch);
      });
    },
  },

  reorderCollections: {
    kind: STRUCTURE,
    autoApprovable: true,
    delivery: "await-decision",
    describe: (p, host) => ({
      title: "Reorder the CRM's collections",
      ...buildDescription("Change the order in which the CRM shows its collections.")
        .inline("CRM", host.origin)
        .json("Order (before)", p.before)
        .json("Order (after)", p.slugs)
        .finish(),
      implementsRevert: false,
    }),
    apply: async (p, host) => {
      const what = "Reordering the collections";
      await applying(host, what, ADMIN, async api => {
        const order = (await api.listCollections()).map(collection => collection.slug);
        if (pending(what, { order }, { order: p.before }, { order: p.slugs })) await api.reorderCollections(p.slugs);
      });
    },
  },

  deleteCollection: {
    kind: DELETE_STRUCTURE,
    // Rule 1 (deletes or removes content), and nothing brings it back.
    autoApprovable: false,
    delivery: "await-decision",
    describe: (p, host) => ({
      title: sanitizeTitle(`Delete the collection "${p.label}"${p.entries ? ` and its ${counted(p.entries)}` : ""} for good`),
      ...buildDescription(p.entries
        ? "Delete this collection and every entry in it, for good. This can't be undone."
        : "Delete this empty collection, for good. This can't be undone.")
        .inline("CRM", host.origin)
        .inline("Collection", p.collection)
        .inline("Name", p.label)
        .inline("Entries deleted, the trash included", String(p.entries))
        .finish(),
      implementsRevert: false,
    }),
    apply: async (p, host) => {
      const what = `Deleting the collection ${p.collection}`;
      await applying(host, what, ADMIN, async api => {
        // The count alone would miss an entry created in place of a deleted one.
        const now = await contentsOf(api, p.collection);
        if (now.entries > p.entries || now.newest > p.newest) {
          throw new ActionApplyError(`${what} was not applied: it gained entries after this was queued, and has ${counted(now.entries)} now.`);
        }
        await api.deleteCollection(p.collection, p.deleteEntries);
      });
    },
  },

  addFields: {
    kind: STRUCTURE,
    autoApprovable: true,
    delivery: "await-decision",
    claimBeforeApply: true,
    describe: (p, host) => ({
      title: sanitizeTitle(p.fields.length === 1
        ? `Add the field "${p.fields[0].label}" to ${p.label}` : `Add ${p.fields.length} fields to ${p.label}`),
      ...buildDescription("Add these fields to a collection of the CRM. Its entries keep what they have.")
        .inline("CRM", host.origin)
        .inline("Collection", p.collection)
        .json("Fields", p.fields)
        .finish(),
      implementsRevert: false,
    }),
    apply: async (p, host) => {
      await applyingSteps(host, `Adding fields to ${p.collection}`, p.fields.map(field =>
        ({ name: `the field ${field.slug}`, run: api => api.addField(p.collection, field) })));
    },
  },

  updateField: {
    kind: STRUCTURE,
    autoApprovable: true,
    delivery: "await-decision",
    describe: (p, host) => {
      const described = buildDescription("Change this field of the CRM. Entries keep their values, and follow the new rules when next saved.")
        .inline("CRM", host.origin)
        .inline("Collection", p.collection)
        .inline("Field", p.field)
        .inline("Name", p.label);
      describeChanges(described, p.before, p.patch);
      return { title: sanitizeTitle(`Edit the field "${p.label}" of ${p.collection}`), ...described.finish(), implementsRevert: false };
    },
    apply: async (p, host) => {
      const what = `Editing the field ${p.field} of ${p.collection}`;
      await applying(host, what, ADMIN, async api => {
        const field = (await api.getCollection(p.collection)).fields.find(candidate => candidate.slug === p.field);
        if (!field) throw new ActionApplyError(`${what} was not applied: the field is gone.`);
        if (pending(what, field, p.before, p.patch)) await api.updateField(p.collection, p.field, p.patch);
      });
    },
  },

  reorderFields: {
    kind: STRUCTURE,
    autoApprovable: true,
    delivery: "await-decision",
    describe: (p, host) => ({
      title: sanitizeTitle(`Reorder the fields of ${p.label}`),
      ...buildDescription("Change the order in which the CRM shows this collection's fields.")
        .inline("CRM", host.origin)
        .inline("Collection", p.collection)
        .json("Order (before)", p.before)
        .json("Order (after)", p.fields)
        .finish(),
      implementsRevert: false,
    }),
    apply: async (p, host) => {
      const what = `Reordering the fields of ${p.collection}`;
      await applying(host, what, ADMIN, async api => {
        const order = (await api.getCollection(p.collection)).fields.map(field => field.slug);
        if (pending(what, { order }, { order: p.before }, { order: p.fields })) await api.reorderFields(p.collection, p.fields);
      });
    },
  },

  deleteField: {
    kind: DELETE_STRUCTURE,
    // Rule 1 (deletes or removes content), and nothing brings it back.
    autoApprovable: false,
    delivery: "await-decision",
    describe: (p, host) => ({
      title: sanitizeTitle(`Delete the field "${p.label}" of ${p.collection} for good`),
      ...buildDescription("Delete this field, and its value in every entry of the collection, for good. This can't be undone.")
        .inline("CRM", host.origin)
        .inline("Collection", p.collection)
        .inline("Field", p.field)
        .inline("Name", p.label)
        .inline("Type", p.type)
        .inline("Entries in the collection, the trash included", String(p.entries))
        .finish(),
      implementsRevert: false,
    }),
    apply: async (p, host) => {
      const what = `Deleting the field ${p.field} of ${p.collection}`;
      await applying(host, what, ADMIN, async api => {
        const field = (await api.getCollection(p.collection)).fields.find(candidate => candidate.slug === p.field);
        if (!field || field.label !== p.label || field.type !== p.type) {
          throw new ActionApplyError(`${what} was not applied: the field changed in the CRM after this was queued, or is gone.`);
        }
        await api.deleteField(p.collection, p.field);
      });
    },
  },

  updateSettings: {
    kind: SETTINGS,
    // Rule 4: one kind covers a harmless rename and a new currency, which every amount is then read in.
    autoApprovable: false,
    delivery: "await-decision",
    describe: (p, host) => {
      const described = buildDescription("Change the CRM's settings, for everyone who uses it. A new currency relabels amounts, and converts none.")
        .inline("CRM", host.origin);
      describeChanges(described, p.before, p.patch);
      return { title: "Change the CRM's settings", ...described.finish(), implementsRevert: false };
    },
    apply: async (p, host) => {
      const what = "Changing the settings";
      await applying(host, what, ADMIN, async api => {
        if (pending(what, await api.getSettings(), p.before, p.patch)) await api.updateSettings(p.patch);
      });
    },
  },

  deleteEntry: {
    kind: DELETE_ENTRIES,
    // Rule 1 (deletes or removes content), and nothing brings it back.
    autoApprovable: false,
    delivery: "await-decision",
    describe: (p, host) => {
      const described = buildDescription(p.collection === "customers"
        ? "Delete this customer and everything they have, for good. This can't be undone."
        : "Delete this entry for good. This can't be undone.")
        .inline("CRM", host.origin)
        .inline("Collection", p.collection)
        .inline("Entry", p.id);
      if (p.title) described.inline("Title", p.title);
      return {
        title: sanitizeTitle(`Delete ${p.title ? `"${p.title}"` : `${p.collection}/${p.id}`} for good`),
        ...described.finish(), implementsRevert: false,
      };
    },
    apply: async (p, host) => {
      const what = `Deleting ${p.collection}/${p.id}`;
      await applying(host, what, MANAGER, async api => {
        if (await isLive(api, p.collection, p.id)) {
          throw new ActionApplyError(`${what} was not applied: it was taken out of the trash after this was queued.`);
        }
        await api.deleteEntry(p.collection, p.id);
      });
    },
  },
};
