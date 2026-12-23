// The pickers' URL grammar. Each configurator module is transpiled standalone and cannot import
// src/site.ts, so the URLs it mints are written twice; these pin the copies to the parser.

import { describe, expect, it } from "vitest";
import collectionConfigurator from "../src/configurator/collection-configurator-ui";
import workspaceConfigurator from "../src/configurator/workspace-configurator-ui";
import { ALL_RESOURCES, COLLECTION_RESOURCE, WORKSPACE_RESOURCE, parseResourceUrl } from "../src/workspace";

// The pickers never call `ui` from these methods; touching it from them is a bug.
const noUi = new Proxy({}, { get() { throw new Error("must not call the ui capability"); } }) as never;

const ORIGIN = "https://crm.example.com";

/** The resource type the Workshop picks for `url`: the first whose pattern matches. */
function resourceTypeOf(url: string) {
  return ALL_RESOURCES.find(resource => new URLPattern(resource.urlPattern).test(url));
}

/** The collection picker's values for a pre-filled URL. */
const prefill = (resourceUrl: string) => collectionConfigurator.initialValuesFromResourceUrl({
  resourceUrl, resourceUrlPattern: COLLECTION_RESOURCE.urlPattern, ui: noUi,
});

describe("workspace picker URL grammar", () => {
  it("mints the CRM's URL the parser accepts, as the workspace type", () => {
    const url = workspaceConfigurator.resourceUrl({ values: { origin: ORIGIN }, ui: noUi });
    expect(parseResourceUrl(url)).toEqual({ origin: ORIGIN });
    expect(resourceTypeOf(url)).toBe(WORKSPACE_RESOURCE);
  });

  it.each(["read", "manage"] as const)("names the level %s, and reads it back", access => {
    const own = workspaceConfigurator.resourceUrl({ values: { origin: ORIGIN, access }, ui: noUi });
    expect(parseResourceUrl(own)).toEqual({ origin: ORIGIN, access });
    expect(resourceTypeOf(own)).toBe(WORKSPACE_RESOURCE);
    expect(workspaceConfigurator.initialValuesFromResourceUrl({ resourceUrl: own, resourceUrlPattern: WORKSPACE_RESOURCE.urlPattern, ui: noUi })).toEqual({ access });
    const one = collectionConfigurator.resourceUrl({ values: { origin: ORIGIN, collection: "customers", access }, ui: noUi });
    expect(parseResourceUrl(one)).toEqual({ origin: ORIGIN, collection: "customers", access });
    expect(resourceTypeOf(one)).toBe(COLLECTION_RESOURCE);
    expect(prefill(one)).toEqual({ collection: "customers", access });
  });

  it("is ready only once the CRM has loaded, at a level the connection allows", () => {
    expect(workspaceConfigurator.isReady({ values: {} })).toBe(false);
    expect(workspaceConfigurator.isReady({ values: { origin: ORIGIN, access: "edit", allowed: "edit" } })).toBe(true);
    expect(workspaceConfigurator.isReady({ values: { origin: ORIGIN, access: "manage", allowed: "edit" } })).toBe(false);
  });
});

describe("collection picker URL grammar", () => {
  it.each(["customers", "site_visits"])("mints a URL for %s the parser accepts, as the collection type", collection => {
    const url = collectionConfigurator.resourceUrl({ values: { origin: ORIGIN, collection }, ui: noUi });
    expect(parseResourceUrl(url)).toEqual({ origin: ORIGIN, collection });
    expect(resourceTypeOf(url)).toBe(COLLECTION_RESOURCE);
  });

  it("round-trips a URL into its initial values", () => {
    const values = { origin: ORIGIN, collection: "customers" };
    const resourceUrl = collectionConfigurator.resourceUrl({ values, ui: noUi });
    expect(prefill(resourceUrl)).toEqual({ collection: "customers", access: "edit" });
  });

  it("takes nothing from the CRM's own URL", () => {
    expect(prefill(`${ORIGIN}/`)).toEqual({});
  });

  it("is ready only with both the CRM and a collection", () => {
    expect(collectionConfigurator.isReady({ values: { origin: ORIGIN } })).toBe(false);
    expect(collectionConfigurator.isReady({ values: { collection: "customers" } })).toBe(false);
    expect(collectionConfigurator.isReady({ values: { origin: ORIGIN, collection: "customers", access: "read", allowed: "edit" } })).toBe(true);
  });
});
