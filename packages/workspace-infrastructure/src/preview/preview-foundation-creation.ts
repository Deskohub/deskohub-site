// The first environment apply is a create-only, draining declaration with
// no services, database payload, frontend grant or queue publishers.
import { Providers } from "@alchemy.run/gcp";
import { Queue, QueueProvider } from "@alchemy.run/gcp/CloudTasks";
import * as IAM from "@alchemy.run/gcp/IAM";
import { Secret, SecretProvider } from "@alchemy.run/gcp/SecretManager";
import {
  previewAccountLogicalIds,
  previewDatabaseSecretLogicalIds,
  previewEnvironmentResources,
  previewQueueInvokerGrantLogicalIds,
  previewQueueLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import * as GcpRetry from "@distilled.cloud/gcp/Retry";
import { apply } from "alchemy/Apply";
import * as Plan from "alchemy/Plan";
import * as Provider from "alchemy/Provider";
import { Stack, type StackSpec } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { State } from "alchemy/State";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";
import * as Semaphore from "effect/Semaphore";
import { declarePreviewEnvironmentDatabase } from "./preview-environment-database";
import {
  onlyNewResources,
  previewGcpRuntime,
  runPreviewDeploy,
} from "./preview-first-deploy";
import {
  type FoundationRequest,
  previewFoundationProvider,
} from "./preview-foundation-provider";
import { makePreviewFoundationState } from "./preview-foundation-state";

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

const providersFor = (accessToken: Redacted.Redacted<string>) =>
  Layer.effect(
    Providers,
    Provider.collection([IAM.ServiceAccount, Queue, Secret, IAM.Member])
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        IAM.ServiceAccountProvider(),
        QueueProvider(),
        SecretProvider(),
        serialMembers
      )
    ),
    Layer.provideMerge(previewGcpRuntime(accessToken))
  );

const resourcesOfType = (ids: ReadonlyArray<string>, type: string) =>
  Object.fromEntries(ids.map((id) => [id, type]));
const types = Object.freeze({
  ...resourcesOfType(
    Object.values(previewAccountLogicalIds),
    IAM.ServiceAccount.Type
  ),
  ...resourcesOfType(Object.values(previewQueueLogicalIds), Queue.Type),
  [previewDatabaseSecretLogicalIds.secret]: Secret.Type,
  ...resourcesOfType(
    [
      ...Object.values(previewDatabaseSecretLogicalIds.accessors),
      previewQueueInvokerGrantLogicalIds.tokenCreator,
      ...Object.values(previewQueueInvokerGrantLogicalIds.actAs),
    ],
    IAM.Member.Type
  ),
});

const deploy = Effect.fn("CreatePreviewFoundation")(function* ({
  prNumber,
  accessToken,
  request,
  authorize,
}: FoundationRequest) {
  const { state: scope } = previewEnvironmentResources({
    repositoryId: deskohubRepositoryId,
    prNumber,
  });
  const stack: StackSpec<undefined> = {
    name: scope.stack,
    stage: scope.stage,
    resources: {},
    bindings: {},
    actions: {},
    output: undefined,
  };
  const input = { prNumber, accessToken, request };
  const state = yield* makePreviewFoundationState(input);
  const check = Effect.runPromiseExitWith(yield* Effect.context());
  const provider = previewFoundationProvider({
    ...input,
    authorize: async (logicalId) => {
      if ((await authorize(logicalId)) !== true) return false;
      const held = await check(state.ownsPending(logicalId));
      return Exit.isSuccess(held) && held.value;
    },
  });
  if (!provider) return;
  return yield* Effect.gen(function* () {
    yield* declarePreviewEnvironmentDatabase({ prNumber, mode: "draining" });
    const plan = yield* Plan.make(stack);
    if (!onlyNewResources(plan, stack, types)) return;
    yield* apply(plan);
    const generations = state.confirmed();
    const evidence = provider.confirmed();
    if (generations && evidence)
      return Object.freeze({ ...evidence, generations });
  }).pipe(
    Effect.provideService(State, Effect.succeed(state)),
    Effect.provide(providersFor(accessToken)),
    GcpRetry.none,
    Effect.provideService(FetchHttpClient.Fetch, provider.fetch),
    Effect.provideService(Stage, stack.stage),
    Effect.provideService(Stack, stack)
  );
});

export const createPreviewFoundation = (input: FoundationRequest) =>
  runPreviewDeploy(deploy(input));
