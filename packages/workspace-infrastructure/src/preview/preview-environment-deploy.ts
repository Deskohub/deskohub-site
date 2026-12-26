// The service phase reuses the already verified foundation's providers
// for planning. It must leave the corresponding resources unchanged.
import { Queue, QueueProvider } from "@alchemy.run/gcp/CloudTasks";
import * as IAM from "@alchemy.run/gcp/IAM";
import { Secret, SecretProvider } from "@alchemy.run/gcp/SecretManager";
import {
  previewAccountLogicalIds,
  previewEnvironmentResources,
  previewFoundationSecrets,
  previewQueueInvokerGrantLogicalIds,
  previewQueueLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import * as Provider from "alchemy/Provider";
import type { StackSpec } from "alchemy/Stack";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import type { FirstCreateChecks } from "./preview-first-create-state";

// Each grant is a full read / change / read policy transaction. Prevent
// Alchemy's independent members from overwriting one another or retrying
// a stale etag. The guard checks every step of the real provider's work.
const serialMembers = Provider.effect(
  IAM.Member,
  Effect.gen(function* () {
    const member = yield* IAM.Member.Provider;
    const lock = yield* Semaphore.make(1);
    const read = member.read;
    if (!read) return yield* Effect.die("Missing IAM member read");
    return {
      ...member,
      // Apply probes dependent members as soon as the parent's outputs
      // resolve, even while another member is still being reconciled.
      read: (input: Parameters<typeof read>[0]) =>
        lock.withPermits(1)(read(input)),
      reconcile: (input: Parameters<typeof member.reconcile>[0]) =>
        lock.withPermits(1)(member.reconcile(input)),
    };
  })
).pipe(Layer.provide(IAM.MemberProvider()));

export const foundationResources = [
  IAM.ServiceAccount,
  Queue,
  Secret,
  IAM.Member,
] as const;
export const foundationProvidersWith = (
  members: typeof serialMembers,
  queues = QueueProvider()
) =>
  Layer.mergeAll(
    IAM.ServiceAccountProvider(),
    queues,
    SecretProvider(),
    members
  );
export const foundationProviders = foundationProvidersWith(serialMembers);
export const resourcesOfType = (ids: ReadonlyArray<string>, type: string) =>
  Object.fromEntries(ids.map((id) => [id, type]));
const foundationSecretEntries = Object.values(previewFoundationSecrets);
export const foundationTypes = Object.freeze({
  ...resourcesOfType(
    Object.values(previewAccountLogicalIds),
    IAM.ServiceAccount.Type
  ),
  ...resourcesOfType(Object.values(previewQueueLogicalIds), Queue.Type),
  ...resourcesOfType(
    foundationSecretEntries.map(({ secret }) => secret),
    Secret.Type
  ),
  ...resourcesOfType(
    [
      ...foundationSecretEntries.flatMap(({ accessors }) =>
        Object.values(accessors)
      ),
      previewQueueInvokerGrantLogicalIds.tokenCreator,
      ...Object.values(previewQueueInvokerGrantLogicalIds.actAs),
    ],
    IAM.Member.Type
  ),
});

export const previewStack = (prNumber: number): StackSpec<undefined> => {
  const { state: scope } = previewEnvironmentResources({
    repositoryId: deskohubRepositoryId,
    prNumber,
  });
  return {
    name: scope.stack,
    stage: scope.stage,
    resources: {},
    bindings: {},
    actions: {},
    output: undefined,
  };
};

export type PendingWritePermission<
  Permission extends (...args: never[]) => Promise<boolean>,
> = (
  ...args: [...Parameters<Permission>, owned: () => Promise<boolean>]
) => Promise<boolean>;

export const pendingWrite = Effect.fn("PreviewFirstDeploy.pendingWrite")(
  function* (state: FirstCreateChecks) {
    const check = Effect.runPromiseExitWith(yield* Effect.context());
    return async (logicalId: string) => {
      const held = await check(state.ownsPending(logicalId));
      return Exit.isSuccess(held) && held.value;
    };
  }
);

// Retirement providers must use their own verified transports.
export const blockedFetch = Object.assign(
  async () => {
    throw new Error("Unplanned preview request");
  },
  { preconnect: () => undefined }
);
