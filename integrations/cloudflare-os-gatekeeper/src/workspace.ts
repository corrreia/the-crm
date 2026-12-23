// What a the-crm workspace is to this gatekeeper, as pure functions: the address a person pastes, the
// resource URLs a binding is made from, the OAuth endpoints under the CRM's origin, and the
// subresource ID every read reports. No I/O.

import { formatSubresourceId, parseSubresourceId } from "@gadgets/gatekeeper-kit/subresource-ids";
import type { SupportedResource } from "@gadgets/workshop-shared/gatekeeper";

/** The vendor id: the `/gatekeeper/<slug>` path, the binding, and the OAuth redirect URI's. */
export const VENDOR_ID = "thecrm";

/**
 * What a connection asks the CRM for. Its scopes contain one another (`read`, `write`, `schema`,
 * `admin`), and the person approving picks one up to the widest asked for, so a connection may come
 * back with `read` alone. `write` is named too for a CRM that does not know `schema` yet. `admin`,
 * which reaches people and plugins, is never asked for.
 */
export const SCOPES = ["write", "schema"] as const;

/** What a binding lets agents do, lowest first: each level includes the ones before it. */
export const ACCESS_LEVELS = ["read", "edit", "manage"] as const;
export type AccessLevel = (typeof ACCESS_LEVELS)[number];

/** Whether `level` includes `needed`. */
export const includesLevel = (level: AccessLevel, needed: AccessLevel): boolean =>
  ACCESS_LEVELS.indexOf(level) >= ACCESS_LEVELS.indexOf(needed);

/** The highest level a connection with `scopes` can serve. */
export function grantedLevel(scopes: readonly string[]): AccessLevel {
  if (scopes.includes("schema") || scopes.includes("admin")) return "manage";
  return scopes.includes("write") ? "edit" : "read";
}

/** Each at the address the CRM's own app shows it at. */
export const WORKSPACE_RESOURCE: SupportedResource = {
  id: "workspace",
  urlPattern: "https://*/",
  title: "CRM",
  description: "Read a whole the-crm workspace and, with approval, change its entries, or also its collections, fields and settings.",
};

export const COLLECTION_RESOURCE: SupportedResource = {
  id: "collection",
  urlPattern: "https://*/c/:collection",
  title: "CRM collection",
  description: "Read one collection of a the-crm workspace and, with approval, change its entries, or also its fields.",
};

/**
 * Narrower first: the Workshop takes the first type whose pattern matches a URL. The pickers in
 * configurator/ mint URLs of each, and __tests__/configurator-url.test.ts checks they land here.
 */
export const ALL_RESOURCES = [COLLECTION_RESOURCE, WORKSPACE_RESOURCE];

/** A CRM address this gatekeeper will not talk to, with a message fit to show the user. */
export class SiteUrlError extends Error {}

/** A collection slug as the CRM defines them. */
const COLLECTION_SLUG = /^[a-z][a-z0-9_]{0,63}$/;
/** A field slug as the CRM defines them. */
const FIELD_SLUG = /^[a-z][a-z0-9_]{0,62}$/;
/** An entry's id: a ULID. */
const ENTRY_ID = /^[0-9A-Za-z]{1,64}$/;

/** Checks an entry's or a customer's id. */
export function entryId(label: string, value: unknown): string {
  if (typeof value !== "string" || !ENTRY_ID.test(value)) {
    throw new TypeError(`${label} must be a CRM entry id, got ${JSON.stringify(value)}.`);
  }
  return value;
}

/** Checks a collection slug. */
export function collectionSlug(value: unknown): string {
  if (typeof value !== "string" || !COLLECTION_SLUG.test(value)) {
    throw new TypeError(`${JSON.stringify(value)} is not a CRM collection slug.`);
  }
  return value;
}

/** Checks a field slug. */
export function fieldSlug(value: unknown): string {
  if (typeof value !== "string" || !FIELD_SLUG.test(value)) {
    throw new TypeError(`${JSON.stringify(value)} is not a CRM field slug: lower case letters, digits and underscores, starting with a letter.`);
  }
  return value;
}

/**
 * Whether `hostname` names somewhere private: loopback, link-local, a private or reserved IPv4 or
 * IPv6 range, or a name that only resolves inside a network. A name resolving to a private address
 * is the runtime's to refuse (`global_fetch_strictly_public`); this catches what a user can type.
 */
export function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (host === "" || host === "localhost" || host.endsWith(".localhost")) return true;
  if (/\.(local|internal|lan|home|arpa|test|invalid|example)$/.test(host)) return true;
  if (!host.includes(".") && !host.includes(":")) return true;

  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19));
  }
  // Any IPv6 literal: a public site is reached by name, and a literal is how one aims at a
  // link-local, unique-local or IPv4-mapped private address.
  return host.includes(":");
}

/**
 * The origin of the CRM address the person pasted: `https://crm.example.com`, with or without a path.
 * Refuses anything but `https`, credentials in the URL, a port, and private hosts.
 * @throws SiteUrlError naming what was wrong.
 */
export function parseSiteOrigin(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new SiteUrlError("That is not a URL. Paste your CRM's address, e.g. https://crm.example.com.");
  }
  if (url.protocol !== "https:") throw new SiteUrlError("The CRM must be served over https.");
  if (url.username || url.password) throw new SiteUrlError("The URL must not carry a username or password.");
  if (url.port) throw new SiteUrlError("The CRM must be on the standard https port.");
  if (isPrivateHost(url.hostname)) {
    throw new SiteUrlError(`${url.hostname} is a private or local address, which this connector does not reach.`);
  }
  return url.origin;
}

/**
 * One binding: a whole workspace, or one of its collections. No `access` is `edit`: what bindings
 * made before there were levels do, so none of them gained anything.
 */
export type ParsedResource = { origin: string; collection?: string; access?: "read" | "manage" };

/** The level of a binding. */
export const levelOf = (resource: ParsedResource): AccessLevel => resource.access ?? "edit";

/**
 * Parses a resource URL: the CRM (`https://<host>/`), or one collection (`https://<host>/c/<collection>`),
 * either with `?access=read|edit|manage`.
 * @throws SiteUrlError for anything else.
 */
export function parseResourceUrl(raw: string): ParsedResource {
  const origin = parseSiteOrigin(raw);
  const url = new URL(raw.trim());
  const query = [...url.searchParams];
  if (url.hash || query.length > 1 || (query.length === 1 && query[0][0] !== "access")) {
    throw new SiteUrlError("The URL must not carry a fragment, or a query other than access.");
  }
  const level = query[0]?.[1] ?? "edit";
  if (!(ACCESS_LEVELS as readonly string[]).includes(level)) throw new SiteUrlError('access must be "read", "edit" or "manage".');
  const access = level === "edit" ? {} : { access: level as "read" | "manage" };
  const path = url.pathname.replace(/\/+$/, "");
  if (path === "") return { origin, ...access };
  const collection = /^\/c\/([^/]+)$/.exec(path)?.[1];
  if (collection !== undefined && COLLECTION_SLUG.test(collection)) return { origin, collection, ...access };
  throw new SiteUrlError("Expected a CRM (https://<host>/) or one collection of it (https://<host>/c/<collection>).");
}

/** The canonical URL of a binding. */
export function resourceUrl(resource: ParsedResource): string {
  const url = resource.collection === undefined ? `${resource.origin}/` : `${resource.origin}/c/${resource.collection}`;
  return resource.access === undefined ? url : `${url}?access=${resource.access}`;
}

// ---------------------------------------------------------------------------
// OAuth endpoints

/** Where a CRM's OAuth 2.1 server answers. */
export type Endpoints = {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  revocationEndpoint: string;
  registrationEndpoint: string;
};

/** The endpoints every the-crm serves under its origin. */
export function fixedEndpoints(origin: string): Endpoints {
  return {
    authorizationEndpoint: `${origin}/oauth/authorize`,
    tokenEndpoint: `${origin}/api/oauth/token`,
    revocationEndpoint: `${origin}/api/oauth/revoke`,
    registrationEndpoint: `${origin}/api/oauth/register`,
  };
}

// ---------------------------------------------------------------------------
// Subresources
//
// One per CRM. Every role there reads every entry, so what a reader may see does not differ within a
// workspace, and asking about each entry would prove nothing more. If the CRM ever limits what a
// person can read, this has to name what was disclosed instead.

/** The ID every read of the CRM at `host` reports. */
export function subresourceId(host: string): string {
  return formatSubresourceId({ fragments: [{ name: "workspace", id: host }] });
}

/**
 * The host of an ID `subresourceId` made.
 * @throws Error for anything else, so a verifier never guesses what an unknown ID names.
 */
export function parseSubresource(id: string): string {
  const { namespace, fragments } = parseSubresourceId(id);
  if (namespace !== undefined || fragments.length !== 1 || fragments[0].name !== "workspace") {
    throw new Error(`Not a CRM subresource: ${id}`);
  }
  return fragments[0].id;
}
