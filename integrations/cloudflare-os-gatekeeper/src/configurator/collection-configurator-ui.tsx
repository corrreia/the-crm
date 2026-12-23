import { Autocomplete, Field, h, Notice, RadioCards, Section, type ConfiguratorUISpec } from "@gadgets/configurator-ui";
import type { CollectionConfiguratorRpc, CollectionConfiguratorValues } from "./collection-configurator-types";

/**
 * One collection of the connected CRM. The CRM comes from the account, fetched once on first render
 * as the workspace picker does; the collection from the CRM's schema.
 */
/** Lowest first, as in src/workspace.ts. */
const LEVELS = ["read", "edit", "manage"];
const within = (access?: string | null, allowed?: string | null) => LEVELS.indexOf(access ?? "") >= 0 && LEVELS.indexOf(access!) <= LEVELS.indexOf(allowed ?? "");
/** The part of the URL that names the level; `edit` goes without, as before there were levels. */
const accessQuery = (access?: string | null) => access && access !== "edit" ? `?access=${access}` : "";
const accessOf = (url: URL) => url.searchParams.get("access") ?? "edit";

let asked = false;
let failure: string | undefined;

export default {
  initial: {},

  isReady({ values }) {
    return typeof values.origin === "string" && values.origin.length > 0 &&
      typeof values.collection === "string" && values.collection.length > 0 &&
      within(values.access, values.allowed);
  },

  // Mirrors the collection branch of `resourceUrl` in src/workspace.ts; see __tests__/configurator-url.test.ts.
  resourceUrl({ values }) {
    if (!values.origin) throw new Error("The CRM has not loaded yet.");
    return `${values.origin}/c/${encodeURIComponent(values.collection ?? "")}${accessQuery(values.access)}`;
  },

  // The CRM is always the account's own, so only the collection and the level are taken from the URL.
  initialValuesFromResourceUrl({ resourceUrl }) {
    const url = new URL(resourceUrl);
    const path = url.pathname.replace(/\/+$/, "");
    const match = /^\/c\/([^/]+)$/.exec(path);
    if (!match) return {};
    try {
      return { collection: decodeURIComponent(match[1]), access: accessOf(url) };
    } catch {
      return {};
    }
  },

  render({ values, setValues, ui }) {
    if (!asked) {
      asked = true;
      ui.getWorkspace().then(({ origin, allowed }) =>
        // A level the URL named is kept, even above the connection's: the notice below then says so.
        setValues({ origin, allowed, access: values.access ?? (allowed === "read" ? "read" : "edit") }), (error: unknown) => {
        failure = error instanceof Error && error.message ? error.message : "Could not load the connected CRM.";
        setValues({});
      });
    }
    if (failure !== undefined) {
      return <Section>
        <Notice tone="error">{failure}</Notice>
      </Section>;
    }
    return <Section>
      <Field
        label="Collection"
        description={`One collection of ${values.origin ?? "the connected CRM"}. The other collections are out of reach.`}
      >
        <Autocomplete
          name="collection"
          value={values.collection}
          placeholder="Search collections..."
          loadOptions={query => ui.listCollections(query)}
          onChange={collection => setValues({ collection })}
        />
      </Field>
      <Field label="What agents may do" description="Reading is free, and every change waits for your approval.">
        <RadioCards
          value={within(values.access, values.allowed) ? values.access : null}
          options={[
            { value: "read", title: "Read", description: "Look up its entries." },
            { value: "edit", title: "Edit entries", description: "Also create, edit, trash and restore them.", disabled: !within("edit", values.allowed) },
            { value: "manage", title: "Manage its fields", disabled: !within("manage", values.allowed),
              description: within("manage", values.allowed ?? "manage")
                ? "Also add, change and delete its fields, and delete entries for good."
                : "To allow it, an admin of the CRM reconnects the account and picks it there." },
          ]}
          onChange={access => setValues({ access })}
        />
      </Field>
      {values.allowed && !within(values.access, values.allowed) &&
        <Notice tone="error">Your connection to the CRM does not allow this. Reconnect the CRM account and pick more access there, or pick less here.</Notice>}
    </Section>;
  },
} satisfies ConfiguratorUISpec<CollectionConfiguratorRpc, CollectionConfiguratorValues>;
