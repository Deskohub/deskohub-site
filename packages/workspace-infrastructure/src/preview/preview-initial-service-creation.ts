// Plan against the generations just confirmed by this invocation. Allow
// the previous resources only as noops and only the seven new resources as
// creates. The state store checks every row update independently.
import { Providers } from "@alchemy.run/gcp";
import { Member } from "@alchemy.run/gcp/IAM";
import { Service, ServiceProvider } from "@alchemy.run/gcp/Run/Service";
import {
  previewInitialServiceGrantLogicalIds,
  previewServiceLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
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
import {
  foundationProviders,
  foundationResources,
  foundationTypes,
  pendingWrite,
  previewStack,
  resourcesOfType,
} from "./preview-environment-deploy";
import { declarePreviewEnvironmentServices } from "./preview-environment-services";
import {
  type PreviewDatabasePin,
  type PreviewProvisionPreparation,
  previewInitialServicesTarget,
} from "./preview-environment-target";
import {
  onlyNewResources,
  previewGcpRuntime,
  runPreviewDeploy,
} from "./preview-first-deploy";
import { externalImagesOnly } from "./preview-image-runtime";
import {
  previewInitialServiceProvider,
  type ServicePermission,
} from "./preview-initial-service-provider";
import { makePreviewInitialServiceState } from "./preview-initial-service-state";
import type { PreviewProviderInput } from "./preview-provider-http";

interface InitialServices extends Omit<PreviewProviderInput, "prNumber"> {
  readonly prepared: PreviewProvisionPreparation;
  readonly database: PreviewDatabasePin;
  readonly receipt: {
    readonly generations: Readonly<Record<string, string>>;
    readonly identities: Readonly<Record<string, string>>;
  };
  readonly authorize: ServicePermission;
}

const providersFor = (accessToken: Redacted.Redacted<string>) =>
  Layer.effect(
    Providers,
    Provider.collection([...foundationResources, Service])
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        foundationProviders,
        ServiceProvider().pipe(Layer.provide(externalImagesOnly))
      )
    ),
    Layer.provideMerge(previewGcpRuntime(accessToken))
  );

const additions = {
  ...resourcesOfType(Object.values(previewServiceLogicalIds), Service.Type),
  ...resourcesOfType(previewInitialServiceGrantLogicalIds, Member.Type),
};

const deploy = Effect.fn("CreateInitialPreviewServices")(function* ({
  prepared,
  database,
  receipt,
  accessToken,
  request,
  authorize,
}: InitialServices) {
  const { desired, bindings } = yield* previewInitialServicesTarget(
    prepared,
    database
  );
  const prNumber = Number(desired.resources.pr_number);
  const stack = previewStack(prNumber);
  const scope = { prNumber, accessToken, request };
  const state = yield* makePreviewInitialServiceState({
    ...scope,
    generations: receipt.generations,
  });
  const held = yield* pendingWrite(state);
  const provider = yield* previewInitialServiceProvider({
    ...scope,
    bindings,
    foundation: receipt.identities,
    authorize: async (id, proof) =>
      (await authorize(id, proof)) === true && held(id),
  });
  if (!provider) return;
  return yield* Effect.gen(function* () {
    yield* declarePreviewEnvironmentServices(bindings, "draining");
    const plan = yield* Plan.make(stack);
    if (!onlyNewResources(plan, stack, additions, foundationTypes)) return;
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

export const createInitialPreviewServices = (input: InitialServices) =>
  runPreviewDeploy(deploy(input));
