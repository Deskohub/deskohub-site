// The first environment apply is a create-only, draining declaration with
// no services, database payload, frontend grant or queue publishers.
import { Providers } from "@alchemy.run/gcp";
import * as GcpRetry from "@distilled.cloud/gcp/Retry";
import { apply } from "alchemy/Apply";
import * as Plan from "alchemy/Plan";
import * as Provider from "alchemy/Provider";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { State } from "alchemy/State";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";
import { declarePreviewEnvironmentDatabase } from "./preview-environment-database";
import {
  foundationProviders,
  foundationResources,
  foundationTypes,
  pendingWrite,
  previewStack,
} from "./preview-environment-deploy";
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

const providersFor = (accessToken: Redacted.Redacted<string>) =>
  Layer.effect(Providers, Provider.collection([...foundationResources])).pipe(
    Layer.provideMerge(foundationProviders),
    Layer.provideMerge(previewGcpRuntime(accessToken))
  );

const deploy = Effect.fn("CreatePreviewFoundation")(function* ({
  prNumber,
  accessToken,
  request,
  authorize,
}: FoundationRequest) {
  const stack = previewStack(prNumber);
  const input = { prNumber, accessToken, request };
  const state = yield* makePreviewFoundationState(input);
  const held = yield* pendingWrite(state);
  const provider = previewFoundationProvider({
    ...input,
    authorize: async (logicalId) => {
      if ((await authorize(logicalId)) !== true) return false;
      return held(logicalId);
    },
  });
  if (!provider) return;
  return yield* Effect.gen(function* () {
    yield* declarePreviewEnvironmentDatabase({ prNumber, mode: "draining" });
    const plan = yield* Plan.make(stack);
    if (!onlyNewResources(plan, stack, foundationTypes)) return;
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
