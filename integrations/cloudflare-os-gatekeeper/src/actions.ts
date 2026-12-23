// Every write this gatekeeper makes, declared with the kit: how each is described to the approver,
// whether a user may let it apply without review, and what applying it sends the CRM.
//
// Nothing is simulated, so every kind is "await-decision": the agent's turn waits for the decision
// instead of reading a CRM in which its write "didn't happen".
//
// An edit carries the entry's `version` read when it was queued, so a save made since (by anyone)
// refuses it with CONFLICT. An edit this binding itself applied is not someone else's change,
// though: edits queued back to back on one entry all carry the same version, so each applied one
// records the step it made (`ownVersions`), and a conflicting one whose queued version leads to the
// entry's current one through those steps alone is sent again at the current version. Trashing takes
// no version, so its apply compares it itself.

import {
  ActionApplyError, ActionOutcomeUnknownError, defineActions,
} from "@gadgets/gatekeeper-kit/actions";
import { buildDescription, sanitizeTitle } from "@gadgets/gatekeeper-kit/action-description";
import type { ActionFileReference } from "@gadgets/gatekeeper-kit/action-files";
import { CrmError, isConflict, type CrmApi } from "./crm-api";
import { fileActions, type FileKinds } from "./files";
import { structureActions, type StructureKinds } from "./structure-actions";
import { refusal } from "./refusal";
import type { EntryInput, EntryPatch } from "./types";

/** What an apply handler may do. */
export type CrmActionHost = {
  /** The CRM's origin, for the approver. */
  origin: string;
  /** Runs `op` with the connection's current token. Not replayed: a write is not safe to repeat. */
  write<T>(op: (api: CrmApi) => Promise<T>): Promise<T>;
  /** The version steps this binding's own applied edits made on entries. */
  ownVersions: OwnVersions;
  /** The bytes a queued action captured. */
  readFile(file: ActionFileReference): Promise<Uint8Array>;
  /** Forgets them, once nothing needs them. */
  releaseFile(file: ActionFileReference): void;
};

export interface OwnVersions {
  /** Whether this binding's own recorded steps alone lead from version `from` to `to`. */
  leads(collection: string, id: string, from: number, to: number): boolean;
  /** Records that one of this binding's edits took the entry from `before` to `after`. */
  record(collection: string, id: string, before: number, after: number): void;
}

export type CreateEntry = EntryInput & {
  collection: string;
  /** The customer's name when queued, for the approver. */
  customerTitle?: string;
};

/** An entry as it was when the write was queued. */
type Located = { collection: string; id: string; title: string; version: number };

export type UpdateEntry = Located & {
  patch: EntryPatch;
  /** What the patch changes, as it was when queued, for the approver's before/after. */
  before: { data: Record<string, unknown>; customerId: string | null };
};

export type TrashEntry = Located;

/** A trashed entry can only be read by listing the trash, so its title is told when it was found. */
export type RestoreEntry = { collection: string; id: string; title?: string };

/** A plugin's tool that is not a plain read, as the CRM described it when queued. */
export type RunPluginTool = { name: string; description: string; destructive: boolean; input: Record<string, unknown> };

export type Kinds = StructureKinds & FileKinds & {
  createEntry: CreateEntry;
  updateEntry: UpdateEntry;
  trashEntry: TrashEntry;
  restoreEntry: RestoreEntry;
  runPluginTool: RunPluginTool;
};

export type CrmAction = { [K in keyof Kinds]: { kind: K; payload: Kinds[K] } }[keyof Kinds];

const EDITS = { tag: "edit-entries", label: "Create, edit and restore entries" } as const;
const TRASH = { tag: "trash-entries", label: "Move entries to the trash" } as const;

const PLUGIN_TOOLS = { tag: "plugin-tools", label: "Run plugins' tools" } as const;

/** Failures the CRM answers before a plugin's code runs. Any other may come after it did something. */
const NOT_RUN = new Set(["FORBIDDEN", "TOOL_NOT_FOUND", "PLUGIN_NOT_FOUND", "PLUGIN_UNAVAILABLE"]);

function label(p: { collection: string; id: string; title?: string }): string {
  return p.title ? `"${p.title}"` : `${p.collection}/${p.id}`;
}

export const actions = defineActions<CrmActionHost, Kinds>({
  createEntry: {
    kind: EDITS,
    autoApprovable: true,
    delivery: "await-decision",
    // A create is not idempotent: a crash after the request must not make a second entry.
    claimBeforeApply: true,
    describe: (p, host) => {
      const described = buildDescription("Create a new entry in the CRM. It is live at once.")
        .inline("CRM", host.origin)
        .inline("Collection", p.collection);
      if (p.customerId) described.inline("Customer", p.customerId);
      if (p.customerTitle) described.inline("Customer name", p.customerTitle);
      described.json("Fields", p.data);
      return {
        title: sanitizeTitle(`Create an entry in ${p.collection}${p.customerTitle ? ` for "${p.customerTitle}"` : ""}`),
        ...described.finish(), implementsRevert: false,
      };
    },
    apply: async (p, host) => {
      const what = `Creating an entry in ${p.collection}`;
      try {
        await host.write(api => api.createEntry(p.collection, { data: p.data, ...(p.customerId ? { customerId: p.customerId } : {}) }));
      } catch (error) {
        const refused = refusal(error, what);
        if (refused instanceof ActionApplyError) throw refused;
        throw new ActionOutcomeUnknownError(`${what} may or may not have happened: ${(error as Error)?.message ?? error}. ` +
          "Check the CRM before asking again.");
      }
    },
  },

  updateEntry: {
    kind: EDITS,
    autoApprovable: true,
    delivery: "await-decision",
    describe: (p, host) => {
      const described = buildDescription("Change this entry in the CRM. The change is live at once.")
        .inline("CRM", host.origin)
        .inline("Collection", p.collection)
        .inline("Entry", p.id)
        .inline("Title", p.title);
      for (const [key, after] of Object.entries(p.patch.data ?? {})) {
        described.json(`${key} (before)`, p.before.data[key] ?? null);
        described.json(`${key} (after)`, after ?? null);
      }
      if (p.patch.customerId !== undefined) {
        described.inline("Customer (before)", p.before.customerId ?? "(none)");
        described.inline("Customer (after)", p.patch.customerId);
      }
      return { title: sanitizeTitle(`Edit ${label(p)} in ${p.collection}`), ...described.finish(), implementsRevert: false };
    },
    apply: async (p, host) => {
      try {
        await host.write(async api => {
          let { version } = p;
          let saved;
          try {
            saved = await api.updateEntry(p.collection, p.id, version, p.patch);
          } catch (error) {
            if (!isConflict(error)) throw error;
            const current = await api.getEntry(p.collection, p.id);
            if (!host.ownVersions.leads(p.collection, p.id, p.version, current.version)) throw error;
            version = current.version;
            saved = await api.updateEntry(p.collection, p.id, version, p.patch);
          }
          host.ownVersions.record(p.collection, p.id, version, saved.version);
        });
      } catch (error) {
        throw refusal(error, `Editing ${label(p)}`);
      }
    },
  },

  trashEntry: {
    kind: TRASH,
    // Rule 1 (deletes or removes content): a trashed customer hides everything they have.
    autoApprovable: false,
    delivery: "await-decision",
    describe: (p, host) => ({
      title: sanitizeTitle(`Move ${label(p)} to the trash`),
      ...buildDescription(p.collection === "customers"
        ? "Move this customer to the trash, which hides them and everything they have. They can be restored."
        : "Move this entry to the trash. It can be restored.")
        .inline("CRM", host.origin)
        .inline("Collection", p.collection)
        .inline("Entry", p.id)
        .inline("Title", p.title)
        .finish(),
      implementsRevert: false,
    }),
    apply: async (p, host) => {
      try {
        await host.write(async api => {
          const { version } = await api.getEntry(p.collection, p.id);
          if (version !== p.version && !host.ownVersions.leads(p.collection, p.id, p.version, version)) {
            throw new CrmError(409, "CONFLICT", "The entry changed.");
          }
          await api.trashEntry(p.collection, p.id);
        });
      } catch (error) {
        throw refusal(error, `Moving ${label(p)} to the trash`);
      }
    },
  },

  restoreEntry: {
    kind: EDITS,
    autoApprovable: true,
    delivery: "await-decision",
    describe: (p, host) => {
      const described = buildDescription("Take this entry out of the trash.")
        .inline("CRM", host.origin)
        .inline("Collection", p.collection)
        .inline("Entry", p.id);
      if (p.title) described.inline("Title", p.title);
      return { title: sanitizeTitle(`Restore ${label(p)}`), ...described.finish(), implementsRevert: false };
    },
    apply: async (p, host) => {
      try {
        await host.write(api => api.restoreEntry(p.collection, p.id));
      } catch (error) {
        throw refusal(error, `Restoring ${label(p)}`);
      }
    },
  },

  runPluginTool: {
    kind: PLUGIN_TOOLS,
    // What a plugin does is its own code's business: it may send an email or raise a payment.
    autoApprovable: false,
    delivery: "await-decision",
    claimBeforeApply: true,
    describe: (p, host) => ({
      title: sanitizeTitle(`${p.destructive ? "Run destructive plugin tool" : "Run plugin tool"} ${p.name}`),
      ...buildDescription(p.destructive
        ? "Run this tool of a CRM plugin. The plugin marks it as destructive: it may delete or overwrite data for good."
        : "Run this tool of a CRM plugin. The plugin's own code decides what it does, which may reach beyond the CRM.")
        .inline("CRM", host.origin)
        .inline("Tool", p.name)
        .inline("What the plugin says it does", p.description || "(nothing)")
        .json("Input", p.input)
        .finish(),
      implementsRevert: false,
    }),
    apply: async (p, host) => {
      try {
        await host.write(api => api.callPluginTool(p.name, p.input));
      } catch (error) {
        const message = (error as Error)?.message ?? String(error);
        if (error instanceof CrmError && error.code && NOT_RUN.has(error.code)) {
          throw new ActionApplyError(`${p.name} was not run: ${message}. The plugin may be off, or the connected person may not use it.`);
        }
        throw new ActionOutcomeUnknownError(`${p.name} failed: ${message}. It may have changed something before failing, ` +
          "so check the CRM before asking again.");
      }
    },
  },

  ...fileActions,
  ...structureActions,
}, { fence: "authority", vendorId: "thecrm" });
