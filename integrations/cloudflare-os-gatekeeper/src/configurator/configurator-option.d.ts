/**
 * Autocomplete row a configurator RPC returns. Local so server code can import configurator types
 * without pulling in `@gadgets/configurator-ui`'s global `JSX`. Mirrors the Google gatekeeper's
 * copy of the same declaration, for the same reason.
 */
export type ConfiguratorOption = {
  value: string;
  title: string;
  subtitle?: string;
  meta?: string;
};
