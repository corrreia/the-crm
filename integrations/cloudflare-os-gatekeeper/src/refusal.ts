// What an approver is told when the CRM refuses a change.

import { ActionApplyError } from "@gadgets/gatekeeper-kit/actions";
import { CrmError, isConflict, isDenial } from "./crm-api";

const WRITING = "the member role or above, and a connection approved for writing";

/** What a refused write tells the approver, or the original error when it was not a refusal. */
export function refusal(error: unknown, what: string, needs = WRITING): unknown {
  if (error instanceof ActionApplyError) return error;
  if (isConflict(error)) {
    return new ActionApplyError(`${what} was not applied: the entry changed in the CRM after this was queued, ` +
      "so applying it could overwrite that change. Ask for it again against the current version.");
  }
  if (isDenial(error)) {
    return new ActionApplyError(`${what} was not applied: ${(error as CrmError).message}. It may be gone, or the ` +
      `connected person may not do this: that needs ${needs}.`);
  }
  if (error instanceof CrmError && error.status >= 400 && error.status < 500 && error.status !== 401) {
    return new ActionApplyError(`${what} was not applied: ${error.message}`);
  }
  return error;
}
