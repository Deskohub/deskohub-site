// One closed-API, publisher-free service update in the complete stack.
// The installed provider still resolves the runtime identity, computes
// the diff and returns the attributes Alchemy persists. The wire adapter
// validates its whole request and supplies the recorded service etag.
import { isDeepStrictEqual } from "node:util";
import { Service, ServiceProvider } from "@alchemy.run/gcp/Run/Service";
import {
  previewClosedServiceLogicalIds,
  previewFoundationLogicalIds,
  previewRolloutOrder,
  previewServiceLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import * as GcpRetry from "@distilled.cloud/gcp/Retry";
import { apply } from "alchemy/Apply";
import * as Plan from "alchemy/Plan";
import * as Provider from "alchemy/Provider";
import { Stack, type StackSpec } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { State } from "alchemy/State";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { previewStack } from "./preview-environment-deploy";
import { previewEnvironmentServiceProps } from "./preview-environment-service-props";
import { declarePreviewServiceChange } from "./preview-environment-services";
import {
  fullDeployment,
  noAdoptionOrRepair,
  runPreviewDeploy,
} from "./preview-first-deploy";
import { interruptedMarkers } from "./preview-grant-retirement-state";
import { externalImagesOnly } from "./preview-image-runtime";
import { previewInitialServices } from "./preview-initial-services";
import { previewServiceChangeTargets } from "./preview-service-change";
import {
  type PreviewServiceChangeInput,
  type PreviewServicePin,
  previewServiceChangePolicy,
} from "./preview-service-change-policy";
import {
  makePreviewServiceChangeState,
  type PreviewServiceChangeChecks,
  type PreviewServiceChangeStateOptions,
  type PreviewServiceProps,
} from "./preview-service-change-state";
import { drainingResources, serviceProviders } from "./preview-service-deploy";
import { serviceUpdateTransport } from "./preview-update-transport";

interface Update
  extends PreviewServiceChangeInput,
    Pick<
      PreviewServiceChangeStateOptions,
      "generations" | "accessToken" | "request"
    > {
  readonly runtimeUniqueId: string;
  readonly authorize: (owned: () => Promise<boolean>) => Promise<boolean>;
  readonly recheck: (owned: () => Promise<boolean>) => Promise<boolean>;
}
const refusal = () => Effect.die("Preview update unverified");
const ids = [...previewFoundationLogicalIds, ...previewClosedServiceLogicalIds];

const expectedTypes: Readonly<Record<string, string>> = drainingResources;

const matchesService = (
  item: Plan.Update,
  props: PreviewServiceProps,
  pin: PreviewServicePin,
  runtimeUniqueId: string,
  name: string
) => {
  const { state } = item;
  const revision = Schema.Literals([
    props.template.revision,
    `${name}/revisions/${props.template.revision}`,
  ]);
  const attributes = Schema.Struct({
    uid: Schema.Literal(pin.uid),
    name: Schema.Literal(name),
    generation: Schema.Literal(pin.generation),
    createTime: Schema.Literal(pin.createTime),
    serviceAccountUniqueId: Schema.Literal(runtimeUniqueId),
    serviceAccount: Schema.Literal(props.template.serviceAccount),
    managedServiceAccount: Schema.Literal(false),
    invokerIamDisabled: Schema.Literal(false),
    reconciling: Schema.Literal(false),
    terminalConditionState: Schema.Literal("CONDITION_SUCCEEDED"),
    latestCreatedRevision: revision,
    latestReadyRevision: revision,
    iamGrants: Schema.Tuple([]),
  });
  return (
    item.adopting === false &&
    Schema.is(attributes)(state.attr) &&
    isDeepStrictEqual(state.props, props) &&
    isDeepStrictEqual(state.bindings, []) &&
    item.bindings.length === 0
  );
};

// A prior step advanced exactly one generation. Check all three rows
// before passing the plan to Apply, including both retained services.
function matchesPriorUpdates(
  plan: Plan.Plan<undefined>,
  id: string,
  generation: string
) {
  let advanced = true;
  const next = String(BigInt(generation) + 1n);
  for (const role of previewRolloutOrder) {
    const key = previewServiceLogicalIds[role];
    if (key === id) advanced = false;
    const expected = advanced ? next : generation;
    const item = plan.resources[key];
    const settled = Schema.Struct({
      status: Schema.Literal(expected === "1" ? "created" : "updated"),
      attr: Schema.Struct({ generation: Schema.Literal(expected) }),
    });
    if (!Schema.is(settled)(item?.state)) return false;
  }
  return !advanced;
}

const settled = (item: Plan.Update | Plan.NoopUpdate) =>
  item.state.removalPolicy === "destroy" &&
  !interruptedMarkers.some((marker) => Object.hasOwn(item.state, marker)) &&
  isDeepStrictEqual(item.state.downstream, item.downstream) &&
  (item.resource.Type === Service.Type || item.state.status === "created");

const matchesRegistration = (
  stack: StackSpec<undefined>,
  key: string,
  item: Plan.Apply
) => {
  const resource = stack.resources[key];
  return (
    resource &&
    resource.Type === expectedTypes[key] &&
    item.resource === resource &&
    noAdoptionOrRepair(resource, item)
  );
};

function onlyOneUpdate(
  plan: Plan.Plan<undefined>,
  stack: StackSpec<undefined>,
  id: string,
  generation: string
) {
  return (
    fullDeployment(plan, stack, ids.length) &&
    matchesPriorUpdates(plan, id, generation) &&
    ids.every((key) => {
      const item = plan.resources[key];
      if (!item || !matchesRegistration(stack, key, item)) return false;
      return key === id
        ? item.action === "update" && settled(item)
        : item.action === "noop" && settled(item);
    })
  );
}

const changeOnly = (
  state: PreviewServiceChangeChecks,
  id: string,
  verified: () => boolean
) =>
  Provider.effect(
    Service,
    Effect.gen(function* () {
      const provider = yield* Service.Provider;
      let used = false;
      const reconcile: typeof provider.reconcile = Effect.fn(
        "PreviewServiceChange.reconcile"
      )(function* (call) {
        if (used || call.id !== id) return yield* refusal();
        used = true;
        if (!(yield* state.ownsChange().pipe(Effect.orDie)))
          return yield* refusal();
        const attr = yield* provider.reconcile(call);
        if (
          !verified() ||
          !(yield* state.confirmChange(attr).pipe(Effect.orDie))
        )
          return yield* refusal();
        return attr;
      });
      return { ...provider, read: refusal, delete: refusal, reconcile };
    })
  ).pipe(
    Layer.provide(ServiceProvider().pipe(Layer.provide(externalImagesOnly)))
  );

const update = Effect.fn("PreviewServiceChange.update")(function* (
  input: Update
) {
  const { request, accessToken, authorize, recheck, runtimeUniqueId } = input;
  const { previous, next, role, service, generations } = structuredClone({
    previous: input.previous,
    next: input.next,
    role: input.role,
    service: input.service,
    generations: input.generations,
  });
  const change = { previous, next, through: role };
  const targets = yield* previewServiceChangeTargets(change);
  const prNumber = Number(targets.previous.desired.resources.pr_number);
  const provider = { prNumber, accessToken, request };
  const descriptor = yield* previewServiceChangePolicy({
    previous,
    next,
    role,
    service,
  });
  const contract = (yield* previewInitialServices(next)).find(
    (item) => item.logicalId === descriptor.logicalId
  );
  if (!contract || descriptor.logicalId !== previewServiceLogicalIds[role])
    return;
  const previousProps = {
    ...previewEnvironmentServiceProps(role, targets.previous),
    isExternal: true,
  };
  const nextProps = {
    ...previewEnvironmentServiceProps(role, targets.next),
    isExternal: true,
  };
  const state = yield* makePreviewServiceChangeState({
    ...provider,
    generations,
    role,
    previousProps,
    nextProps,
  });
  const transport = serviceUpdateTransport(
    provider,
    descriptor,
    contract,
    runtimeUniqueId,
    state,
    authorize,
    recheck
  );
  if (!transport) return;
  const stack = previewStack(prNumber);
  const applied = yield* Effect.gen(function* () {
    yield* declarePreviewServiceChange(change);
    const plan = yield* Plan.make(stack);
    const id = descriptor.logicalId;
    if (!onlyOneUpdate(plan, stack, id, service.generation)) return false;
    const item = plan.resources[id];
    if (
      item?.action !== "update" ||
      !matchesService(
        item,
        previousProps,
        service,
        runtimeUniqueId,
        descriptor.body.name
      )
    )
      return false;
    yield* apply(plan);
    return true;
  }).pipe(
    Effect.provideService(State, Effect.succeed(state)),
    Effect.provide(
      serviceProviders(
        accessToken,
        undefined,
        changeOnly(state, descriptor.logicalId, () => !!transport.confirmed())
      )
    ),
    GcpRetry.none,
    Effect.provideService(FetchHttpClient.Fetch, transport.fetch),
    Effect.provideService(Stage, stack.stage),
    Effect.provideService(Stack, stack)
  );
  if (!applied) return;
  const rows = state.confirmed();
  const pin = transport.confirmed();
  return rows && pin
    ? Object.freeze({ generations: rows, service: pin })
    : undefined;
});

export const applyPreviewServiceChange = (input: Update) =>
  runPreviewDeploy(update(input));
