import { Providers } from "@alchemy.run/gcp";
import { Member } from "@alchemy.run/gcp/IAM";
import { Service, ServiceProvider } from "@alchemy.run/gcp/Run/Service";
import {
  previewInitialServiceGrantLogicalIds,
  previewPublishingLogicalIds,
  previewServiceLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import * as GcpRetry from "@distilled.cloud/gcp/Retry";
import { apply } from "alchemy/Apply";
import * as Plan from "alchemy/Plan";
import * as Provider from "alchemy/Provider";
import { Stack, type StackSpec } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { State, type StateService } from "alchemy/State";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";
import {
  foundationProviders,
  foundationResources,
  foundationTypes,
  resourcesOfType,
} from "./preview-environment-deploy";
import { declarePreviewEnvironmentServices } from "./preview-environment-services";
import type { PreviewServiceBindings } from "./preview-environment-target";
import { onlyNewResources, previewGcpRuntime } from "./preview-first-deploy";
import { externalImagesOnly } from "./preview-image-runtime";

export const serviceProviders = (
  accessToken: Redacted.Redacted<string>,
  foundation = foundationProviders
) =>
  Layer.effect(
    Providers,
    Provider.collection([...foundationResources, Service])
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        foundation,
        ServiceProvider().pipe(Layer.provide(externalImagesOnly))
      )
    ),
    Layer.provideMerge(previewGcpRuntime(accessToken))
  );

const services = {
  ...resourcesOfType(Object.values(previewServiceLogicalIds), Service.Type),
  ...resourcesOfType(previewInitialServiceGrantLogicalIds, Member.Type),
};

const publishers = resourcesOfType(previewPublishingLogicalIds, Member.Type);
export const drainingResources = { ...foundationTypes, ...services };

// These two deploys both plan the complete stack. The first can only add
// services and their invokers. The second can only add queue publishers.
interface ServiceStage {
  readonly bindings: PreviewServiceBindings;
  readonly stack: StackSpec<undefined>;
  readonly state: StateService;
  readonly accessToken: Redacted.Redacted<string>;
  readonly fetch: typeof globalThis.fetch;
}
type ServiceDeployment = ServiceStage &
  (
    | { readonly mode: "draining" }
    | { readonly mode: "publishing"; readonly planned: () => boolean }
  );
export const applyPreviewServices = Effect.fn("ApplyPreviewServices")(
  function* (input: ServiceDeployment) {
    const { bindings, stack, mode } = input;
    yield* declarePreviewEnvironmentServices(bindings, mode);
    const plan = yield* Plan.make(stack);
    const valid =
      mode === "draining"
        ? onlyNewResources(plan, stack, services, foundationTypes)
        : input.planned() &&
          onlyNewResources(
            plan,
            stack,
            publishers,
            drainingResources,
            "checked"
          );
    if (!valid) return false;
    yield* apply(plan);
    return true;
  },
  (program, { stack, state, accessToken, fetch }) =>
    program.pipe(
      Effect.provideService(State, Effect.succeed(state)),
      Effect.provide(serviceProviders(accessToken)),
      GcpRetry.none,
      Effect.provideService(FetchHttpClient.Fetch, fetch),
      Effect.provideService(Stage, stack.stage),
      Effect.provideService(Stack, stack)
    )
);
