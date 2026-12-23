import { Field, h, Notice, RadioCards, Section, type ConfiguratorUISpec } from "@gadgets/configurator-ui";
import type { WorkspaceConfiguratorRpc, WorkspaceConfiguratorValues } from "./workspace-configurator-types";

/**
 * A connection is to one CRM, so the resource is that CRM, and only the level is picked. The CRM is fetched once, on first render; the runtime has no effects, so
 * the fetch is kept from repeating by module state, and its arrival re-renders through `setValues`.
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
    return typeof values.origin === "string" && values.origin.length > 0 && within(values.access, values.allowed);
  },

  // Mirrors the workspace branch of `resourceUrl` in src/workspace.ts; see __tests__/configurator-url.test.ts.
  resourceUrl({ values }) {
    if (!values.origin) throw new Error("The CRM has not loaded yet.");
    return `${values.origin}/${accessQuery(values.access)}`;
  },

  // The CRM is always the account's own, so only the level is taken from the URL.
  initialValuesFromResourceUrl({ resourceUrl }) {
    return { access: accessOf(new URL(resourceUrl)) };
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
      <Field label="CRM" description={values.origin ?? "Loading the connected CRM..."} />
      <Field
        label="What agents may do"
        description="In the whole CRM, as far as your role there reaches. Reading is free, and every change waits for your approval."
      >
        <RadioCards
          value={within(values.access, values.allowed) ? values.access : null}
          options={[
            { value: "read", title: "Read", description: "Look up customers, everything they have, and every other collection." },
            { value: "edit", title: "Edit entries", description: "Also create, edit, trash and restore entries, and use plugins' tools.",
              disabled: !within("edit", values.allowed) },
            { value: "manage", title: "Manage the structure", disabled: !within("manage", values.allowed),
              description: within("manage", values.allowed ?? "manage")
                ? "Also create, change and delete collections and fields, change the settings, and delete entries for good."
                : "Collections, fields and settings. To allow it, an admin of the CRM reconnects the account and picks it there." },
          ]}
          onChange={access => setValues({ access })}
        />
      </Field>
      {values.allowed && !within(values.access, values.allowed) &&
        <Notice tone="error">Your connection to the CRM does not allow this. Reconnect the CRM account and pick more access there, or pick less here.</Notice>}
    </Section>;
  },
} satisfies ConfiguratorUISpec<WorkspaceConfiguratorRpc, WorkspaceConfiguratorValues>;
