// The registry is the only resource this deploy can plan or reconcile.
// No default GCP credential chain, bucket setup or general-purpose client.
import { isDeepStrictEqual } from "node:util";
import { Credentials, GcpEnvironment, Providers } from "@alchemy.run/gcp";
import {
  Repository,
  RepositoryProvider,
} from "@alchemy.run/gcp/ArtifactRegistry";
import {
  previewRegistryLogicalId,
  previewRegistryProps,
  previewSandboxProject as project,
  previewSandboxRegion as region,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import * as GcpRetry from "@distilled.cloud/gcp/Retry";
import { apply } from "alchemy/Apply";
import * as Plan from "alchemy/Plan";
import { collection } from "alchemy/Provider";
import { Stack, type StackSpec } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { State } from "alchemy/State";
import { layerWebCrypto } from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import type * as Redacted from "effect/Redacted";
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
  const runtime = Layer.mergeAll(
    Layer.succeed(
      Credentials,
      Effect.succeed({ accessToken, projectId: project })
    ),
    Layer.succeed(
      GcpEnvironment,
      Effect.succeed({ accessToken, project, region })
    ),
    FetchHttpClient.layer
  );
  return Layer.effect(Providers, collection([Repository])).pipe(
    Layer.provideMerge(RepositoryProvider()),
    Layer.provideMerge(runtime)
  );
};

// In particular, a plan to resume an interrupted "creating" row can also
// have action === "create". Never adopt it, rename it or try the POST again.
const onlyNewRepository = (
  plan: Plan.Plan<undefined>,
  stack: StackSpec<undefined>,
  prNumber: number
) => {
  const item = plan.resources[previewRegistryLogicalId];
  const resource = stack.resources[previewRegistryLogicalId];
  const expected = previewRegistryProps({
    repositoryId: deskohubRepositoryId,
    prNumber,
  });
  return (
    !!resource &&
    resource.Adopt === false &&
    resource.Type === Repository.Type &&
    Object.keys(plan.resources).length === 1 &&
    Object.keys(plan.actions).length === 0 &&
    Object.keys(plan.actionDeletions).length === 0 &&
    Object.keys(plan.deletions).length === 0 &&
    !plan.destroy &&
    plan.output === undefined &&
    item?.action === "create" &&
    item.resource === resource &&
    item.state === undefined &&
    item.renamedFrom === undefined &&
    item.deferredAdoption === undefined &&
    item.adoptionBlocked === undefined &&
    isDeepStrictEqual(item.props, expected)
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

// Exit the deploy scope and release its lease before the controller examines
// the settled state. Never return credentials, provider diagnostics or a plan.
export const createPreviewRegistry = async (input: RegistryRequest) => {
  try {
    const exit = await Effect.runPromiseExit(
      deploy(input).pipe(
        Effect.scoped,
        Effect.provide(Layer.merge(layerWebCrypto, Logger.layer([])))
      )
    );
    return Exit.isSuccess(exit) ? exit.value : undefined;
  } catch {
    return;
  }
};
