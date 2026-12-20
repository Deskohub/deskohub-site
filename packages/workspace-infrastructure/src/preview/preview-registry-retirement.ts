// Remove one PR's image repository from its registry stack. The stack
// declares nothing, so Alchemy plans exactly one delete of the
// repository's row. That row must still be the one its creation wrote: the
// canonical props, Google's recorded attributes at the confirmed creation
// time and the `destroy` removal policy.
//
// Alchemy's Apply first records the row as `deleting`. The provider's
// delete then checks that the store owns the removal and calls the
// controller's `remove` once, which may ask `owned()` before its own
// delete. Only a literal `true` from `remove`, followed by Google's
// NOT_FOUND for a canonical GET of the repository, confirms the removal,
// after which the store deletes the row at its `deleting` generation.
// The repository provider never sends a request of its own: no read,
// reconcile, delete or retry, and every other provider request is blocked.

import { isDeepStrictEqual } from "node:util";
import { Providers } from "@alchemy.run/gcp";
import {
  Repository,
  RepositoryProvider,
} from "@alchemy.run/gcp/ArtifactRegistry";
import {
  previewEnvironmentResources,
  previewImageRegistry,
  previewRegistryLogicalId,
  previewRegistryProps,
  previewSandboxProject,
  previewSandboxRegion,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import * as GcpRetry from "@distilled.cloud/gcp/Retry";
import { apply } from "alchemy/Apply";
import * as Plan from "alchemy/Plan";
import * as Provider from "alchemy/Provider";
import { Stack, type StackSpec } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { State } from "alchemy/State";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { blockedFetch } from "./preview-environment-deploy";
import {
  onlyRetainedResources,
  previewGcpRuntime,
  runPreviewDeploy,
} from "./preview-first-deploy";
import { makePreviewRegistryRetirementState } from "./preview-grant-retirement-state";
import { removeOnce, selectedLeaf } from "./preview-leaf-retirement";
import { decodeNotFound, previewProviderHttp } from "./preview-provider-http";
import { providerTimestampPattern } from "./preview-provider-time";
import { previewRegistryStage } from "./preview-registry";
import { artifactRegistryOrigin } from "./preview-registry-provider";

export interface RegistryRetirementInput {
  readonly prNumber: number;
  readonly accessToken: Redacted.Redacted<string>;
  /** Reaches Cloud Storage for the state and Google for the final GET. */
  readonly request: (url: string, init: RequestInit) => Promise<Response>;
  /** The repository row's verified generation, keyed by its logical ID. */
  readonly generations: Readonly<Record<string, string>>;
  /** The repository's creation time, as its creation confirmed it. */
  readonly created: string;
  /**
   * Deletes the repository, called at most once. It may delete only while
   * `owned()` answers `true`, and must answer `true` only once Google
   * confirmed the delete.
   */
  readonly remove: (owned: () => Promise<boolean>) => Promise<boolean>;
}

export interface RegistryRetirement {
  /** Every surviving row's generation: none once the repository is gone. */
  readonly generations: Readonly<Record<string, never>>;
}

/** Every refusal looks the same and carries nothing from either side. */
class PreviewRegistryRetirementRefused extends Data.TaggedError(
  "PreviewRegistryRetirementRefused"
) {
  override readonly message = "Preview registry retirement refused";
}

const refusal = () => new PreviewRegistryRetirementRefused();
const refused = () => Effect.fail(refusal());

const decodeCreated = Schema.decodeUnknownOption(
  Schema.String.check(Schema.isPattern(providerTimestampPattern))
);

/** The repository's identity and the attributes its creation recorded. */
const registryTarget = (prNumber: number, created: string) => {
  const scope = { repositoryId: deskohubRepositoryId, prNumber };
  const props = previewRegistryProps(scope);
  const registry = previewImageRegistry(
    previewEnvironmentResources(scope).environment_id
  );
  // The provider records Google's answer with the ownership labels
  // stripped, so the row's labels are exactly the declared user labels.
  const decodeAttr = Schema.decodeUnknownOption(
    Schema.Struct({
      name: Schema.Literal(registry.name),
      repositoryId: Schema.Literal(registry.id),
      project: Schema.Literal(previewSandboxProject),
      location: Schema.Literal(previewSandboxRegion),
      format: Schema.Literal("DOCKER"),
      mode: Schema.Literal("STANDARD_REPOSITORY"),
      labels: Schema.Record(Schema.String, Schema.String),
      registryUri: Schema.optionalKey(Schema.Literal(registry.registryUri)),
      immutableTags: Schema.Literal(true),
      cleanupPolicyDryRun: Schema.Literal(false),
      sizeBytes: Schema.optionalKey(
        Schema.String.check(Schema.isPattern(/^(0|[1-9][0-9]{0,19})$/))
      ),
      createTime: Schema.Literal(created),
      updateTime: Schema.optionalKey(
        Schema.String.check(Schema.isPattern(providerTimestampPattern))
      ),
    }),
    { onExcessProperty: "error" }
  );
  const recorded = (attr: Plan.Delete["state"]["attr"]) => {
    const decoded = decodeAttr(attr);
    return (
      Option.isSome(decoded) &&
      isDeepStrictEqual(decoded.value.labels, props.labels)
    );
  };
  return {
    id: previewRegistryLogicalId,
    type: Repository.Type,
    props,
    registry,
    attributes: recorded,
  };
};

type Target = ReturnType<typeof registryTarget>;

// The registry stack has no namespace. The original creation leaves the
// provider mode unstamped and permits only explicit destruction.
const originalRepository = (state: Plan.Delete["state"]) =>
  state.fqn === previewRegistryLogicalId &&
  state.logicalId === previewRegistryLogicalId &&
  state.namespace === undefined &&
  state.resourceType === Repository.Type &&
  state.removalPolicy === "destroy" &&
  state.providerMode === undefined;

const untouched = (state: Plan.Delete["state"]) =>
  state.adoptionBlocked === undefined &&
  state.propsIncomplete === undefined &&
  state.downstream.length === 0 &&
  state.bindings.length === 0;

/** Whether the plan only deletes the repository's untouched creation row. */
const onlyRepositoryDelete = (
  plan: Plan.Plan<undefined>,
  stack: StackSpec<undefined>,
  target: Target
) => {
  if (!onlyRetainedResources(plan, stack, {}, 1)) return;
  const item = plan.deletions[previewRegistryLogicalId];
  if (
    !item ||
    !selectedLeaf(item, target) ||
    item.resource.RemovalPolicy !== "destroy" ||
    !originalRepository(item.state) ||
    !untouched(item.state)
  )
    return;
  return { instanceId: item.state.instanceId, attr: item.state.attr };
};

type RepositoryDelete = Provider.ProviderService<Repository>["delete"];

// Keep the installed provider's identity and stables, but never let it
// read, reconcile or delete anything itself.
const retirementProviders = (
  accessToken: Redacted.Redacted<string>,
  remove: RepositoryDelete
) =>
  Layer.effect(Providers, Provider.collection([Repository])).pipe(
    Layer.provideMerge(
      Provider.effect(
        Repository,
        Effect.gen(function* () {
          const repository = yield* Repository.Provider;
          return {
            ...repository,
            diff: refused,
            read: refused,
            reconcile: refused,
            list: refused,
            lookup: refused,
            delete: remove,
          };
        })
      ).pipe(Layer.provide(RepositoryProvider()))
    ),
    Layer.provideMerge(previewGcpRuntime(accessToken))
  );

const retire = Effect.fn("RetirePreviewRegistry")(function* ({
  prNumber,
  accessToken,
  request,
  generations,
  created,
  remove,
}: RegistryRetirementInput) {
  if (
    !Number.isSafeInteger(prNumber) ||
    prNumber < 1 ||
    Option.isNone(decodeCreated(created)) ||
    !(remove instanceof Function)
  ) {
    return;
  }
  const http = previewProviderHttp({ prNumber, accessToken, request }, refusal);
  if (!http) return;
  const target = yield* Effect.try({
    try: () => registryTarget(prNumber, created),
    catch: refusal,
  });
  const stack: StackSpec<undefined> = {
    ...previewRegistryStage(prNumber),
    resources: {},
    bindings: {},
    actions: {},
    output: undefined,
  };
  const state = yield* makePreviewRegistryRetirementState({
    prNumber,
    accessToken,
    request,
    generations,
  });
  const absent = http
    .exchange("GET", `${artifactRegistryOrigin}/v1/${target.registry.name}`)
    .pipe(
      Effect.map(
        ({ status, text }) =>
          status === 404 && Option.isSome(decodeNotFound(text))
      ),
      Effect.orDie
    );
  const removeLeaf = removeOnce(target, state, remove, absent);
  let planned: ReturnType<typeof onlyRepositoryDelete>;
  const removeRepository: RepositoryDelete = (call) =>
    planned &&
    call.instanceId === planned.instanceId &&
    isDeepStrictEqual(call.output, planned.attr)
      ? removeLeaf(call)
      : refused();

  const applied = yield* Effect.gen(function* () {
    const plan = yield* Plan.make(stack);
    planned = onlyRepositoryDelete(plan, stack, target);
    if (!planned) return false;
    yield* apply(plan);
    return true;
  }).pipe(
    Effect.provideService(State, Effect.succeed(state)),
    Effect.provide(retirementProviders(accessToken, removeRepository)),
    GcpRetry.none,
    Effect.provideService(FetchHttpClient.Fetch, blockedFetch),
    Effect.provideService(Stage, stack.stage),
    Effect.provideService(Stack, stack)
  );
  const rows = yield* state.verifiedGenerations;
  if (!applied || !rows || Reflect.ownKeys(rows).length !== 0) return;
  return Object.freeze({
    generations: Object.freeze({}),
  }) satisfies RegistryRetirement;
});

/**
 * Removes one PR's image repository and its registry stack row. Resolves to
 * `{ generations: {} }` once Google confirmed the repository gone and the
 * row was deleted at the generation this deploy wrote, otherwise to
 * `undefined` without provider details.
 */
export const applyRegistryRetirement = (
  input: RegistryRetirementInput
): Promise<RegistryRetirement | undefined> => runPreviewDeploy(retire(input));
