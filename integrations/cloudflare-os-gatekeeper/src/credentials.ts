// What the account Durable Object shares with the rest of the Worker: the public view of a grant,
// the verifier's own API, and a credential source over one account. Kept apart from the-crm.ts so
// the facet and hook modules can use them without an import cycle.

import { CredentialSource } from "@gadgets/gatekeeper-kit/credentials";
import type { GatekeeperUserVerifier } from "@gadgets/workshop-shared/gatekeeper";
import { isAuthError } from "./crm-api";
import { VENDOR_ID, grantedLevel, includesLevel, type AccessLevel } from "./workspace";

/** What the gadget is told when the connection no longer works. */
export const RECONNECT_MESSAGE =
  "The CRM connection has expired or was revoked. Reconnect the CRM account.";

/** Refuses what the person did not allow when they approved the connection at the CRM. */
export function requireGranted(scopes: readonly string[], needed: AccessLevel): void {
  if (includesLevel(grantedLevel(scopes), needed)) return;
  throw new Error(needed === "manage"
    ? "This CRM connection was not approved for changing the CRM's structure. An admin of the CRM must reconnect the CRM account " +
      "and allow changing the structure."
    : "This CRM connection was approved for reading only. Reconnect the CRM account and allow writing to make changes.");
}

/**
 * What a facet sees of the grant: the access token and the CRM it is for. The refresh token and
 * the OAuth client never cross the account boundary.
 */
export type PublicGrant = { accessToken: string; expiresAt?: number; origin: string; scopes: string[] };

/** This gatekeeper's method on its own verifier; the overseer hands it back only to this gatekeeper. */
export interface CrmVerifierApi extends GatekeeperUserVerifier {
  /**
   * Whether the observer's own connection can read each subresource (see `subresourceId`), in
   * order. Throws when it cannot tell, which says nothing about access.
   */
  checkSubresourceAccess(subresources: string[]): Promise<boolean[]>;
}

/** The `UserAccount` holding the connection `userObjectId` names. */
export const accountStub = (exports: Cloudflare.Exports, userObjectId: string) =>
  exports.UserAccount.get(exports.UserAccount.idFromString(userObjectId));

/** Credentials for the account behind `userObjectId`, as a facet, driver or entrypoint reads them. */
export function accountSource(exports: Cloudflare.Exports, userObjectId: string): CredentialSource<PublicGrant> {
  return new CredentialSource<PublicGrant>({
    // A fresh stub per read: a source can outlive the request that made it.
    account: () => accountStub(exports, userObjectId),
    isAuthError,
    expiredMessage: RECONNECT_MESSAGE,
    vendorId: VENDOR_ID,
  });
}
