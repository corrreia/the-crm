import type { ConfiguratorOption } from "./configurator-option";
import type { AccessValues, ConfiguratorWorkspace } from "./workspace-configurator-types";
export type { ConfiguratorOption, ConfiguratorWorkspace };

export type CollectionConfiguratorValues = AccessValues & { origin?: string | null; collection?: string | null };

export interface CollectionConfiguratorRpc {
  /** The CRM this account is connected to. */
  getWorkspace(): Promise<ConfiguratorWorkspace>;
  /** The CRM's collections whose slug or label contains `query`, as slug-valued options. */
  listCollections(query: string): Promise<ConfiguratorOption[]>;
}
