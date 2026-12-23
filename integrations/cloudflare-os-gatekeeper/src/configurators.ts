// Server side of the workspace and collection pickers (configurator/*-configurator-ui.tsx). Each UI
// runs in a sandboxed iframe that cannot make a request, so everything a picker needs from the
// account or the CRM goes through these over RPC.

import { RpcTarget } from "cloudflare:workers";
import type { CredentialSource } from "@gadgets/gatekeeper-kit/credentials";
import type { ConfiguratorOption } from "./configurator/configurator-option";
import type { CollectionConfiguratorRpc } from "./configurator/collection-configurator-types";
import type { ConfiguratorWorkspace, WorkspaceConfiguratorRpc } from "./configurator/workspace-configurator-types";
import { accountSource, accountStub, type PublicGrant } from "./credentials";
import { CrmApi } from "./crm-api";
import { grantedLevel } from "./workspace";

/** Case-insensitive substring match on any of `fields`. */
function matches(query: string, ...fields: (string | undefined)[]): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return fields.some(field => field?.toLowerCase().includes(q));
}

/**
 * A picker's reach into one account. Both are private fields: an RpcTarget's own properties are
 * reachable over RPC, and the frame must get answers, never the credentials behind them.
 */
abstract class CrmConfiguratorUI extends RpcTarget {
  readonly #account: () => ReturnType<typeof accountStub>;
  readonly #creds: CredentialSource<PublicGrant>;

  constructor(exports: Cloudflare.Exports, userObjectId: string) {
    super();
    this.#account = () => accountStub(exports, userObjectId);
    this.#creds = accountSource(exports, userObjectId);
  }

  async getWorkspace(): Promise<ConfiguratorWorkspace> {
    const { origin, scopes } = await this.#account().getSite();
    return { origin, allowed: grantedLevel(scopes) };
  }

  protected api<T>(op: (api: CrmApi) => Promise<T>): Promise<T> {
    return this.#creds.run(creds => op(new CrmApi(creds.origin, creds.accessToken)), { replayable: true });
  }
}

export class WorkspaceConfiguratorUI extends CrmConfiguratorUI implements WorkspaceConfiguratorRpc {}

export class CollectionConfiguratorUI extends CrmConfiguratorUI implements CollectionConfiguratorRpc {
  async listCollections(query: string): Promise<ConfiguratorOption[]> {
    const collections = await this.api(api => api.listCollections());
    return collections
      .filter(collection => matches(query, collection.slug, collection.label))
      .map(collection => ({
        value: collection.slug,
        title: collection.label,
        ...(collection.description ? { subtitle: collection.description } : {}),
        ...(collection.label !== collection.slug ? { meta: collection.slug } : {}),
      }));
  }
}
