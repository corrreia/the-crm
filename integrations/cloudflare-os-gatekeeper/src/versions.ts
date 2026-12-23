// Which version steps of an entry this binding made itself, as pure logic.

/**
 * One version step an applied edit of this binding made on an entry (see `OwnVersions` in
 * actions.ts). Kept a week, and at most this many per entry: far past any queue of pending edits.
 */
export type OwnStep = { before: number; after: number; at: number };
export const OWN_STEP_TTL_MS = 7 * 86_400_000;
export const MAX_OWN_STEPS = 20;
export const ownStepsKey = (collection: string, id: string) => `ownver:${collection}:${id}`;

/** Whether `steps` alone lead from version `from` to `to`. Versions only grow, so this ends. */
export function leadsTo(steps: readonly Omit<OwnStep, "at">[], from: number, to: number): boolean {
  let version = from;
  while (version < to) {
    const next = steps.find(step => step.before === version && step.after > version);
    if (!next) return false;
    version = next.after;
  }
  return version === to;
}
