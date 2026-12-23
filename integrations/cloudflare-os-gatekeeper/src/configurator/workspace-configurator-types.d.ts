/** The account's connected CRM. One connection is one CRM, so the picker has nothing to choose. */
export type ConfiguratorWorkspace = {
  origin: string;
  /** The highest level the connection allows. */
  allowed: ConfiguratorAccess;
};

/** What a binding lets agents do, lowest first. Matches `AccessLevel` in src/workspace.ts. */
export type ConfiguratorAccess = "read" | "edit" | "manage";

/** `allowed` is not chosen: it is the connection's, kept with the values so `isReady` can see it. */
export type AccessValues = { access?: string | null; allowed?: string | null };

export type WorkspaceConfiguratorValues = AccessValues & { origin?: string | null };

export interface WorkspaceConfiguratorRpc {
  /** The CRM this account is connected to. */
  getWorkspace(): Promise<ConfiguratorWorkspace>;
}
