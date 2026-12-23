// The files of `file` fields: what an agent may hand `attachFiles()`, and the actions that attach
// and remove them. Bytes wait for a decision in the gatekeeper's storage, not in the CRM, which
// forgets an upload no entry is saved with within a day.
//
// Both change the field's list as it is when applied, not as it was when queued: they add to it or
// take from it, so a save made meanwhile is kept rather than a reason to refuse.

import { ActionApplyError, ActionOutcomeUnknownError, type ActionDefinition } from "@gadgets/gatekeeper-kit/actions";
import { buildDescription, sanitizeTitle } from "@gadgets/gatekeeper-kit/action-description";
import type { ActionFileReference } from "@gadgets/gatekeeper-kit/action-files";
import { isCredentialsExpired } from "@gadgets/gatekeeper-kit/credentials";
import type { CrmActionHost } from "./actions";
import type { CrmApi } from "./crm-api";
import { refusal } from "./refusal";
import type { EntryFile } from "./types";

/** One call's files, and one read: an RPC message carries at most 32 MiB. */
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
/** The CRM's own limit for a field. */
export const MAX_FILES = 20;
const MAX_NAME_CHARS = 200;
/** A media type as the CRM accepts them; any other it would store as plain bytes. */
const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,99}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,99}$/;
/** Characters that hide, or turn around, part of a name. */
const UNSEEN = /[\p{Cc}\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

const TYPE_BY_EXTENSION: Record<string, string> = {
  pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif",
  txt: "text/plain", md: "text/markdown", csv: "text/csv", xml: "application/xml", json: "application/json", zip: "application/zip",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

export type CheckedFile = { name: string; type: string; bytes: Uint8Array };

const mb = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

/** The files an agent passed, checked, each with its media type. */
export function checkFiles(value: unknown): CheckedFile[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_FILES) {
    throw new TypeError(`files must be an array of 1 to ${MAX_FILES} files.`);
  }
  const files = value.map((file: unknown, i) => {
    const at = `files[${i}]`;
    if (typeof file !== "object" || file === null) throw new TypeError(`${at} must be { name, bytes, type? }.`);
    const { name, bytes, type } = file as { name?: unknown; bytes?: unknown; type?: unknown };
    if (typeof name !== "string" || !name.trim() || name.length > MAX_NAME_CHARS || /[/\\]/.test(name) || UNSEEN.test(name)) {
      throw new TypeError(`${at}.name must be a file name of at most ${MAX_NAME_CHARS} characters, without a path.`);
    }
    if (!(bytes instanceof Uint8Array)) throw new TypeError(`${at}.bytes must be a Uint8Array.`);
    if (bytes.byteLength === 0) throw new TypeError(`${name} is empty.`);
    if (type !== undefined && (typeof type !== "string" || !MEDIA_TYPE.test(type))) {
      throw new TypeError(`${at}.type must be a media type, such as "application/pdf".`);
    }
    const extension = /\.([A-Za-z0-9]+)$/.exec(name.trim())?.[1]?.toLowerCase() ?? "";
    return { name: name.trim(), type: type ?? TYPE_BY_EXTENSION[extension] ?? "application/octet-stream", bytes };
  });
  const total = files.reduce((sum, file) => sum + file.bytes.byteLength, 0);
  if (total > MAX_FILE_BYTES) throw new TypeError(`These files are ${mb(total)} together; one call takes at most ${mb(MAX_FILE_BYTES)}.`);
  return files;
}

/** The files a `file` field holds. */
export function filesIn(value: unknown): EntryFile[] {
  return Array.isArray(value) ? value as EntryFile[] : [];
}

type OnEntry = { collection: string; id: string; title: string; field: string };
export type AttachFiles = OnEntry & { files: { name: string; type: string; file: ActionFileReference }[] };
export type RemoveFiles = OnEntry & { files: EntryFile[] };
export type FileKinds = { attachFiles: AttachFiles; removeFiles: RemoveFiles };

/** Handles of the bytes an action still needs. */
export function fileHandles(action: { kind: string; payload: unknown }): string[] {
  return action.kind === "attachFiles" ? (action.payload as AttachFiles).files.map(({ file }) => file.handle) : [];
}

const counted = (files: { name: string }[]) => files.length === 1 ? files[0]!.name : `${files.length} files`;

const describeOn = (prose: string, p: OnEntry, host: CrmActionHost) => buildDescription(prose)
  .inline("CRM", host.origin).inline("Collection", p.collection).inline("Entry", p.id).inline("Title", p.title).inline("Field", p.field);

/**
 * Saves the list `change` makes of the field's current one. The step is not recorded as this
 * binding's own: an edit queued before it that replaces the list would then drop what it added.
 */
async function saveList(api: CrmApi, p: OnEntry, change: (current: EntryFile[]) => { id: string }[]): Promise<void> {
  const { data, version } = await api.getEntry(p.collection, p.id);
  await api.updateEntry(p.collection, p.id, version, { data: { [p.field]: change(filesIn(data[p.field])).map(({ id }) => ({ id })) } });
}

const attachFiles: ActionDefinition<AttachFiles, CrmActionHost> = {
  kind: { tag: "attach-files", label: "Attach files to entries" },
  autoApprovable: true,
  delivery: "await-decision",
  // Attaching twice would leave the files there twice.
  claimBeforeApply: true,
  describe: (p, host) => {
    const described = describeOn("Attach these files to this entry in the CRM, next to those it has. Whoever can read the entry can open them.", p, host);
    p.files.forEach(({ name, type, file }, i) => described.file(`File ${i + 1}`,
      { name, mediaType: type, size: file.size, sha256: file.digest, origin: "agent" }));
    return { title: sanitizeTitle(`Attach ${counted(p.files)} to "${p.title}"`), ...described.finish(), implementsRevert: false };
  },
  apply: async (p, host) => {
    const what = `Attaching ${counted(p.files)} to "${p.title}"`;
    const release = () => p.files.forEach(({ file }) => host.releaseFile(file));
    let saving = false;
    try {
      await host.write(async api => {
        const added: EntryFile[] = [];
        for (const { name, type, file } of p.files) added.push(await api.uploadFile(name, type, await host.readFile(file)));
        await saveList(api, p, current => {
          if (current.length + added.length > MAX_FILES) throw new ActionApplyError(`${what} was not applied: the field holds at most ${MAX_FILES} files.`);
          saving = true;
          return [...current, ...added];
        });
      });
    } catch (error) {
      const refused = refusal(error, what);
      if (refused instanceof ActionApplyError) {
        release();
        throw refused;
      }
      // Until the entry is saved nothing shows in the CRM, so it can be tried again.
      if (!saving || isCredentialsExpired(error)) throw error;
      release();
      throw new ActionOutcomeUnknownError(`${what} may or may not have happened: ${(error as Error)?.message ?? error}. Check the entry before asking again.`);
    }
    release();
  },
  reject: async (p, host) => p.files.forEach(({ file }) => host.releaseFile(file)),
};

const removeFiles: ActionDefinition<RemoveFiles, CrmActionHost> = {
  kind: { tag: "remove-files", label: "Remove files from entries" },
  // The CRM deletes a file taken off its entry for good.
  autoApprovable: false,
  delivery: "await-decision",
  describe: (p, host) => {
    const described = describeOn("Take these files off this entry in the CRM, which deletes them for good.", p, host);
    p.files.forEach(({ name, type, size }, i) => described.file(`File ${i + 1}`, { name, mediaType: type, size, origin: "provider" }));
    return { title: sanitizeTitle(`Delete ${counted(p.files)} from "${p.title}"`), ...described.finish(), implementsRevert: false };
  },
  apply: async (p, host) => {
    const gone = new Set(p.files.map(({ id }) => id));
    try {
      await host.write(api => saveList(api, p, current => current.filter(({ id }) => !gone.has(id))));
    } catch (error) {
      throw refusal(error, `Removing ${counted(p.files)} from "${p.title}"`);
    }
  },
};

export const fileActions = { attachFiles, removeFiles };
