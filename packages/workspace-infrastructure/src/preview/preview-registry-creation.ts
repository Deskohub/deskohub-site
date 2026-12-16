// The registry is the only resource this deploy can plan or reconcile.
// No default GCP credential chain, bucket setup or general-purpose client.
import { isDeepStrictEqual } from "node:util";
import { Providers } from "@alchemy.run/gcp";
import {
  Repository,
  RepositoryProvider,
} from "@alchemy.run/gcp/ArtifactRegistry";
import {
  previewRegistryLogicalId,
  previewRegistryProps,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import * as GcpRetry from "@distilled.cloud/gcp/Retry";
import { apply } from "alchemy/Apply";
import * as Plan from "alchemy/Plan";
import { collection } from "alchemy/Provider";
import { Stack, type StackSpec } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { State } from "alchemy/State";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";
import {
  onlyNewResources,
  previewGcpRuntime,
  runPreviewDeploy,
} from "./preview-first-deploy";
import {
  declarePreviewRegistry,
  previewRegistryStage,
} from "./preview-registry";
import { previewRegistryProvider } from "./preview-registry-provider";
import { makePreviewRegistryState } from "./preview-registry-state";

type RegistryRequest = {
  readonly prNumber: number;
  readonly accessToken: Redacted.Redacted<string>;
  readonly request: (url: string, init: RequestInit) => Promise<Response>;
  readonly authorize: () => Promise<boolean>;
};

const providersFor = (accessToken: Redacted.Redacted<string>) => {
  return Layer.effect(Providers, collection([Repository])).pipe(
    Layer.provideMerge(RepositoryProvider()),
    Layer.provideMerge(previewGcpRuntime(accessToken))
  );
};

const onlyNewRepository = (
  plan: Plan.Plan<undefined>,
  stack: StackSpec<undefined>,
  prNumber: number
) => {
  if (
    !onlyNewResources(plan, stack, {
      [previewRegistryLogicalId]: Repository.Type,
    })
  )
    return false;
  const item = plan.resources[previewRegistryLogicalId];
  return (
    item?.action === "create" &&
    isDeepStrictEqual(
      item.props,
      previewRegistryProps({
        repositoryId: deskohubRepositoryId,
        prNumber,
      })
    )
  );
};

const deploy = Effect.fn("CreatePreviewRegistry")(function* ({
  prNumber,
  accessToken,
  request,
  authorize,
}: RegistryRequest) {
  const stack: StackSpec<undefined> = {
    ...previewRegistryStage(prNumber),
    resources: {},
    bindings: {},
    actions: {},
    output: undefined,
  };
  const scope = { prNumber, accessToken, request };
  const state = yield* makePreviewRegistryState(scope);
  const runStateCheck = Effect.runPromiseExitWith(yield* Effect.context());
  const provider = previewRegistryProvider({
    ...scope,
    authorize: async () => {
      if ((await authorize()) !== true) return false;
      const held = await runStateCheck(state.ownsPending);
      return Exit.isSuccess(held) && held.value;
    },
  });
  if (!provider) return;
  return yield* Effect.gen(function* () {
    yield* declarePreviewRegistry(prNumber);
    const plan = yield* Plan.make(stack);
    if (!onlyNewRepository(plan, stack, prNumber)) return;
    yield* apply(plan);
    const created = provider.confirmed();
    const generation = state.confirmed();
    if (created && generation) return { created, generation };
  }).pipe(
    Effect.provideService(State, Effect.succeed(state)),
    Effect.provide(providersFor(accessToken)),
    GcpRetry.none,
    Effect.provideService(FetchHttpClient.Fetch, provider.fetch),
    Effect.provideService(Stage, stack.stage),
    Effect.provideService(Stack, stack)
  );
});

export const createPreviewRegistry = (input: RegistryRequest) =>
  runPreviewDeploy(deploy(input));
