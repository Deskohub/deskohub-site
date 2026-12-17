// Restore the API first, then the deployment's own frontend, and only then
// the approved queue publishers. Every service must already be updated.
// No earlier create path accepts an updated service as a settled row.
import { Member } from "@alchemy.run/gcp/IAM";
import {
  previewAdmissionGrants,
  previewPublishingLogicalIds,
  previewServiceLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import * as GcpRetry from "@distilled.cloud/gcp/Retry";
import { apply } from "alchemy/Apply";
import * as Plan from "alchemy/Plan";
import { Stack, type StackSpec } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { State } from "alchemy/State";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { FetchHttpClient } from "effect/http";
import * as Predicate from "effect/Predicate";
import { pendingWrite, previewStack } from "./preview-environment-deploy";
import {
  declareClosingPreviewServices,
  declarePreviewEnvironmentServices,
} from "./preview-environment-services";
import {
  initialDatabaseVersion,
  type PreviewServiceBindings,
  previewEnvironmentTarget,
} from "./preview-environment-target";
import {
  makePreviewReopeningState,
  type PreviewReopeningChecks,
  type PreviewReopeningStateOptions,
  type PreviewReopeningStep,
} from "./preview-first-create-state";
import {
  freshCreation,
  fullDeployment,
  noAdoptionOrRepair,
  runPreviewDeploy,
} from "./preview-first-deploy";
import {
  type PreviewPublishingEvidence,
  type PreviewPublishingRequest,
  previewPublishingProvider,
} from "./preview-publishing-provider";
import {
  type PreviewAdmissionStep,
  previewReopeningProvider,
} from "./preview-reopening-provider";
import { drainingResources, serviceProviders } from "./preview-service-deploy";

type Permission = (
  logicalId: string,
  owned: () => Promise<boolean>,
  policies?: PreviewPublishingEvidence
) => Promise<boolean>;

type Reopening = Omit<PreviewReopeningStateOptions, "prNumber" | "step"> & {
  readonly bindings: PreviewServiceBindings;
  readonly authorize: Permission;
} & (
    | { readonly step: PreviewAdmissionStep; readonly policyEtag: string }
    | {
        readonly step: "publishing";
        readonly queuePolicies: PreviewPublishingRequest["queuePolicies"];
      }
  );

const pendingMembers = {
  "api-access": [previewAdmissionGrants.api.logicalId],
  "frontend-access": [previewAdmissionGrants.frontend.logicalId],
  publishing: previewPublishingLogicalIds,
} as const satisfies Record<PreviewReopeningStep, ReadonlyArray<string>>;
const services: ReadonlySet<string> = new Set(
  Object.values(previewServiceLogicalIds)
);

// Check every plan node against the declaration, including the noops.
// A proposal to replace a frontend member would temporarily admit two
// deployments. Only a fresh, directly observed absence can permit a grant.
const onlyNextGrants = (
  plan: Plan.Plan<undefined>,
  stack: StackSpec<undefined>,
  step: PreviewReopeningStep
) => {
  const prior: Readonly<Record<string, string>> = drainingResources;
  const waiting: ReadonlySet<string> = new Set(pendingMembers[step]);
  const expected = Object.keys(prior).filter(
    (id) =>
      id !== previewAdmissionGrants.frontend.logicalId || step !== "api-access"
  );
  if (step === "publishing") expected.push(...previewPublishingLogicalIds);
  return (
    fullDeployment(plan, stack, expected.length) &&
    expected.every((id) => {
      const item = plan.resources[id];
      const resource = stack.resources[id];
      if (!resource || item?.resource !== resource) return false;
      if (waiting.has(id))
        return (
          resource.Type === Member.Type &&
          item.action === "create" &&
          freshCreation(resource, item, "checked")
        );
      return (
        item.action === "noop" &&
        resource.Type === prior[id] &&
        noAdoptionOrRepair(resource, item) &&
        item.state.status === (services.has(id) ? "updated" : "created")
      );
    })
  );
};

const permission = Effect.fn("PreviewReopening.permission")(function* (
  state: PreviewReopeningChecks,
  authorize: Permission
) {
  const held = yield* pendingWrite(state);
  const check = Effect.runPromiseExitWith(yield* Effect.context());
  return async (logicalId: string, policies?: PreviewPublishingEvidence) => {
    if (!(await held(logicalId))) return false;
    let active = true;
    const owned = async () => {
      if (!active) return false;
      const result = await check(state.ownsReopening());
      return active && Exit.isSuccess(result) && result.value;
    };
    try {
      return (
        (await authorize(logicalId, owned, policies)) === true &&
        (await held(logicalId))
      );
    } finally {
      active = false;
    }
  };
});

const declare = (
  bindings: PreviewServiceBindings,
  step: PreviewReopeningStep
) =>
  step === "api-access"
    ? declareClosingPreviewServices(bindings, "draining", "frontend-withdrawn")
    : declarePreviewEnvironmentServices(
        bindings,
        step === "publishing" ? "publishing" : "draining"
      );

const deploy = Effect.fn("PreviewReopening.deploy")(function* (
  input: Reopening
) {
  const { step, accessToken, request, generations, authorize: approve } = input;
  const bindings = yield* Effect.try(() => structuredClone(input.bindings));
  const target = yield* previewEnvironmentTarget(bindings);
  if (
    target.databaseVersion !== initialDatabaseVersion ||
    !(approve instanceof Function)
  )
    return;
  const prNumber = Number(target.desired.resources.pr_number);
  const scope = { prNumber, accessToken, request };
  const stack = previewStack(prNumber);
  const state = yield* makePreviewReopeningState({
    ...scope,
    step,
    generations,
  });
  const authorize = yield* permission(state, approve);
  const provider =
    step === "publishing"
      ? previewPublishingProvider({
          ...scope,
          authorize,
          queuePolicies: input.queuePolicies,
        })
      : previewReopeningProvider({
          ...scope,
          authorize,
          step,
          deploymentId: target.deploymentId,
          policyEtag: input.policyEtag,
        });
  if (!provider) return;
  const applied = yield* Effect.gen(function* () {
    yield* declare(bindings, step);
    const plan = yield* Plan.make(stack);
    if (!provider.planned() || !onlyNextGrants(plan, stack, step)) return false;
    yield* apply(plan);
    return true;
  }).pipe(
    Effect.provideService(State, Effect.succeed(state)),
    Effect.provide(serviceProviders(accessToken)),
    GcpRetry.none,
    Effect.provideService(FetchHttpClient.Fetch, provider.fetch),
    Effect.provideService(Stage, stack.stage),
    Effect.provideService(Stack, stack)
  );
  if (!applied) return;
  const rows = state.confirmed();
  const policies = provider.confirmed();
  if (!rows || !policies) return;
  return Predicate.isString(policies)
    ? Object.freeze({ generations: rows, policyEtag: policies })
    : Object.freeze({ generations: rows, queuePolicies: policies });
});

export const applyPreviewReopening = (input: Reopening) =>
  runPreviewDeploy(deploy(input));
