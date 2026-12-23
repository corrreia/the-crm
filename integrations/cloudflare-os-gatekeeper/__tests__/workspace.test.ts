/// <reference types="node" />
import { lstatSync, readlinkSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CrmApi, isAuthError } from "../src/crm-api";
import { leadsTo } from "../src/versions";
import { SiteUrlError, isPrivateHost, parseResourceUrl, parseSiteOrigin, parseSubresource, resourceUrl, subresourceId } from "../src/workspace";

describe("CRM addresses", () => {
  it("takes the origin of an https URL, any page of the CRM included", () => {
    expect(parseSiteOrigin("https://CRM.Example.com/")).toBe("https://crm.example.com");
    expect(parseSiteOrigin(" https://crm.example.com/c/customers ")).toBe("https://crm.example.com");
  });

  it.each([
    ["http://crm.example.com", /https/],
    ["https://user:pw@crm.example.com", /username or password/],
    ["https://crm.example.com:8443", /standard https port/],
    ["https://localhost", /private or local/],
    ["https://app.localhost", /private or local/],
    ["https://127.0.0.1", /private or local/],
    ["https://10.1.2.3", /private or local/],
    ["https://172.20.0.1", /private or local/],
    ["https://192.168.1.10", /private or local/],
    ["https://169.254.169.254", /private or local/],
    ["https://100.64.0.1", /private or local/],
    ["https://[::1]", /private or local/],
    ["https://[fd00::1]", /private or local/],
    ["https://intranet", /private or local/],
    ["https://cms.internal", /private or local/],
    ["not a url", /not a URL/],
  ])("refuses %s", (raw, message) => {
    expect(() => parseSiteOrigin(raw)).toThrow(SiteUrlError);
    expect(() => parseSiteOrigin(raw)).toThrow(message);
  });

  it("keeps public addresses", () => {
    expect(isPrivateHost("8.8.8.8")).toBe(false);
    expect(isPrivateHost("172.32.0.1")).toBe(false);
    expect(isPrivateHost("crm.example.org")).toBe(false);
  });
});

describe("resource URLs", () => {
  it("parses a CRM and a collection, and round-trips them", () => {
    for (const [raw, parsed] of [
      ["https://crm.example.com", { origin: "https://crm.example.com" }],
      ["https://crm.example.com/", { origin: "https://crm.example.com" }],
      ["https://crm.example.com/c/site_visits/", { origin: "https://crm.example.com", collection: "site_visits" }],
      // No level is "edit", so what was bound before there were levels gains nothing.
      ["https://crm.example.com/?access=edit", { origin: "https://crm.example.com" }],
      ["https://crm.example.com/?access=manage", { origin: "https://crm.example.com", access: "manage" }],
      ["https://crm.example.com/c/plans?access=read", { origin: "https://crm.example.com", collection: "plans", access: "read" }],
    ] as const) {
      expect(parseResourceUrl(raw)).toEqual(parsed);
      expect(parseResourceUrl(resourceUrl(parsed))).toEqual(parsed);
    }
  });

  it.each(["https://crm.example.com/settings", "https://crm.example.com/c/customers/01ABC", "https://crm.example.com/c/Not-A-Slug",
    "https://crm.example.com/?q=1", "https://crm.example.com/?access=admin", "https://crm.example.com/?access=read&access=manage"])("refuses %s", raw => {
    expect(() => parseResourceUrl(raw)).toThrow(SiteUrlError);
  });
});

describe("subresource IDs", () => {
  it("round-trips the host, and refuses anything else", () => {
    expect(parseSubresource(subresourceId("crm.example.com"))).toBe("crm.example.com");
    expect(() => parseSubresource("site/crm.example.com")).toThrow(/Not a CRM subresource/);
  });
});

describe("own version steps", () => {
  it("lead somewhere only when unbroken", () => {
    const steps = [{ before: 1, after: 2 }, { before: 2, after: 3 }, { before: 4, after: 5 }];
    expect(leadsTo(steps, 1, 3)).toBe(true);
    expect(leadsTo(steps, 1, 5)).toBe(false);
    expect(leadsTo(steps, 3, 1)).toBe(false);
  });
});

const api = (response: Response) => new CrmApi("https://crm.example.com", "crm_x", async () => response);

describe("the API client", () => {
  it("tells a dead token from other failures", async () => {
    const refused = await api(Response.json({ success: false, error: { code: "INVALID_TOKEN", message: "Token expired" } }, { status: 401 }))
      .getSettings().catch((error: unknown) => error);
    expect(isAuthError(refused)).toBe(true);
    const html = await api(new Response("<h1>Bad gateway</h1>", { status: 502 })).getSettings().catch((error: unknown) => error);
    expect(isAuthError(html)).toBe(false);
    expect(html).toMatchObject({ status: 502 });
  });

  it("explains Cloudflare Access's sign-in page instead of following it", async () => {
    await expect(api(new Response(null, { status: 302, headers: { Location: "https://acme.cloudflareaccess.com/cdn-cgi/access/login/x" } }))
      .getSettings()).rejects.toThrow(/behind Cloudflare Access/);
  });
});

it("hands the agent the very types this code compiles against", () => {
  const path = new URL("../src/types.txt", import.meta.url).pathname;
  expect(lstatSync(path).isSymbolicLink()).toBe(true);
  expect(readlinkSync(path)).toBe("types.d.ts");
});
