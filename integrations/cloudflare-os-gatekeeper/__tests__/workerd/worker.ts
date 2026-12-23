// Test worker for the workerd suite. Re-exports the production entrypoints so miniflare can bind
// the Durable Objects, and adds `TestHooks`, which reaches the gatekeeper as the overseer does.
//
// `TestHooks` has to be a Durable Object: a `DurableObjectClass` from `ctx.exports.X({props})` is
// only reachable through `ctx.facets`, which is how the overseer instantiates a gatekeeper. A stub to
// a facet, or to a session it mints, cannot be handed to the test, so TestHooks runs each scenario
// itself and returns the result as plain data.

import { DurableObject, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import type {
  ActionDescription, ConnectHandoff, GatekeeperConnectCallback, ObservationDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import type { CrmGatekeeperProps } from "../../src/gatekeeper.js";

export { default } from "../../src/the-crm.js";
export * from "../../src/the-crm.js";
import { CrmVerifier, GatekeeperUserImpl as ProductionUser } from "../../src/the-crm.js";

/**
 * The account entrypoint, under its production name, which the account mints it by. Under the
 * capnweb-validate *vite* plugin, which applies `@validateRpc()` in memory here, decorated
 * `WorkerEntrypoint` exports are not registered in `ctx.exports`; the production build registers
 * them. An undecorated subclass registers, and inherits the production behaviour exactly.
 */
export class GatekeeperUserImpl extends ProductionUser {}

/** The verifier entrypoint, reachable for tests -- see `GatekeeperUserImpl`. */
export class TestVerifier extends CrmVerifier {}

type UserProps = { userObjectId: string };

type TestExports = {
  CrmGatekeeperImpl(options: { props: CrmGatekeeperProps }): DurableObjectClass;
  GatekeeperUserImpl(options: { props: UserProps }): Record<string, (...args: unknown[]) => Promise<unknown>>;
  TestVerifier(options: { props: UserProps }): Record<string, (...args: unknown[]) => Promise<unknown>>;
  TestCallback(options: { props: UserProps }): Fetcher<GatekeeperConnectCallback>;
  TestHooks: DurableObjectNamespace<TestHooks>;
};

/** What the Workshop's connect callback was told, by account. */
const expiredNotices = new Map<string, number>();

/** A stand-in for the Workshop's connect callback, persistent as the Workshop's own is. */
export class TestCallback extends WorkerEntrypoint<Cloudflare.Env, UserProps> {
  async credentialsExpired(): Promise<void> {
    const id = this.ctx.props.userObjectId;
    expiredNotices.set(id, (expiredNotices.get(id) ?? 0) + 1);
  }

  async complete(): Promise<ConnectHandoff> {
    return { targetOrigin: "http://localhost:8787", ticket: "first-connect" };
  }

  /** A reconnect's handoff carries its stage id as the ticket, so a test can commit that stage. */
  async reconnectComplete(stageId: string): Promise<ConnectHandoff> {
    return { targetOrigin: "http://localhost:8787", ticket: stageId };
  }
}

/** An approval queue that records what it is asked. */
export class RecordingQueue extends RpcTarget {
  readonly submitted: Array<{ actionId: number; description: ActionDescription }> = [];
  readonly observations: ObservationDescription[] = [];

  async submitAction(actionId: number, description: ActionDescription): Promise<void> {
    this.submitted.push({ actionId, description });
  }

  async authorizeObservation(description: ObservationDescription): Promise<void> {
    this.observations.push(description);
  }
}

/** A forwarded call's result as plain data: an expected rejection crossing RPC also reports as unhandled. */
export type Outcome<T> = { ok: T } | { error: string };

async function outcome<T>(fn: () => Promise<T>): Promise<Outcome<T>> {
  try {
    return { ok: await fn() };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** One call on the session: a method and its arguments. */
export type Step = [method: string, ...args: unknown[]];

type Callable = Record<string, (...args: unknown[]) => Promise<unknown>> & Partial<Disposable>;

type GatekeeperFacet = {
  describe(): Promise<unknown>;
  getAutoApprovableActions(): Promise<unknown>;
  startSession(queue: RpcTarget): Promise<Callable>;
  applyAction(actionId: number, cache: RpcTarget): Promise<void>;
  rejectAction(actionId: number): Promise<unknown>;
  verifyObserverAccess(observers: { id: string; verifier: unknown }[], subresources: string[]):
    Promise<{ allowedObserverIds: string[] }>;
};

class NullGitCache extends RpcTarget {}

export class TestHooks extends DurableObject<Cloudflare.Env> {
  #queues = new Map<string, RecordingQueue>();

  get #exports(): TestExports {
    return this.ctx.exports as unknown as TestExports;
  }

  #gatekeeper(facetName: string, props: CrmGatekeeperProps): GatekeeperFacet {
    return this.ctx.facets.get(facetName, () => ({
      class: this.#exports.CrmGatekeeperImpl({ props }),
    })) as unknown as GatekeeperFacet;
  }

  #queue(facetName: string): RecordingQueue {
    let queue = this.#queues.get(facetName);
    if (!queue) this.#queues.set(facetName, queue = new RecordingQueue());
    return queue;
  }

  /** Opens a session, makes the calls in `steps` on it in turn, and returns the last one's result. */
  async run(facetName: string, props: CrmGatekeeperProps, steps: Step[]): Promise<Outcome<unknown>> {
    return await outcome(async () => {
      const session = await this.#gatekeeper(facetName, props).startSession(this.#queue(facetName));
      try {
        let result: unknown;
        for (const [method, ...args] of steps) {
          result = await session[method](...args);
        }
        return result;
      } finally {
        session[Symbol.dispose]?.();
      }
    });
  }

  queueLog(facetName: string): { submitted: RecordingQueue["submitted"]; observations: RecordingQueue["observations"] } {
    const queue = this.#queue(facetName);
    return { submitted: queue.submitted, observations: queue.observations };
  }

  async describe(facetName: string, props: CrmGatekeeperProps): Promise<Outcome<unknown>> {
    return await outcome(() => this.#gatekeeper(facetName, props).describe());
  }

  async autoApprovable(facetName: string, props: CrmGatekeeperProps): Promise<Outcome<unknown>> {
    return await outcome(() => this.#gatekeeper(facetName, props).getAutoApprovableActions());
  }

  async applyAction(facetName: string, props: CrmGatekeeperProps, actionId: number): Promise<Outcome<void>> {
    return await outcome(() => this.#gatekeeper(facetName, props).applyAction(actionId, new NullGitCache()));
  }

  async rejectAction(facetName: string, props: CrmGatekeeperProps, actionId: number): Promise<Outcome<unknown>> {
    return await outcome(() => this.#gatekeeper(facetName, props).rejectAction(actionId));
  }

  async verifyObserverAccess(facetName: string, props: CrmGatekeeperProps,
                             observers: { id: string; userObjectId: string }[], subresources: string[]):
      Promise<Outcome<{ allowedObserverIds: string[] }>> {
    const minted = observers.map(({ id, userObjectId }) =>
      ({ id, verifier: this.#exports.TestVerifier({ props: { userObjectId } }) }));
    return await outcome(() => this.#gatekeeper(facetName, props).verifyObserverAccess(minted, subresources));
  }

  // -- account ----------------------------------------------------------------------------

  async installCallback(userObjectId: string, initiationNonce: string): Promise<void> {
    const callback = this.#exports.TestCallback({ props: { userObjectId } });
    const account = this.ctx.exports.UserAccount.get(this.ctx.exports.UserAccount.idFromString(userObjectId));
    await account.setCallback(callback, initiationNonce);
  }

  async user(userObjectId: string, method: string, ...args: unknown[]): Promise<Outcome<unknown>> {
    return await outcome(() => this.#exports.GatekeeperUserImpl({ props: { userObjectId } })[method](...args));
  }

  /**
   * Opens the picker for `resourceType` as the Workshop does, and makes one call on its capability,
   * as the frame would. Returns the frame's HTML and that call's result as plain data.
   */
  async configurator(userObjectId: string, resourceType: string, method?: string, ...args: unknown[]):
      Promise<Outcome<{ iframeHtml: string; result?: unknown }>> {
    return await outcome(async () => {
      const user = this.#exports.GatekeeperUserImpl({ props: { userObjectId } });
      const frame = await user.startResourceConfigurator(resourceType) as { iframeHtml: string; ui: Callable };
      try {
        return { iframeHtml: frame.iframeHtml, ...(method ? { result: await frame.ui[method](...args) } : {}) };
      } finally {
        frame.ui[Symbol.dispose]?.();
      }
    });
  }

  expiredNotices(userObjectId: string): number {
    return expiredNotices.get(userObjectId) ?? 0;
  }
}
