// One closed, drained preview step per complete Alchemy plan. Members of
// the same policy leave together. All later resources survive unchanged.
import {
  type PreviewDeliveryStep,
  previewDeliveryGrantProps,
  previewDeliveryStep,
  previewEnvironmentSecretId,
  previewFoundationSecrets,
  previewSandboxProjectNumber,
  previewServiceGrantProps,
  previewServiceInvokerLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { isIamPolicyEtag } from "@deskohub/workspace-cloud-run/preview-provider";
import * as GcpRetry from "@distilled.cloud/gcp/Retry";
import { apply } from "alchemy/Apply";
import * as Plan from "alchemy/Plan";
import { Stack, type StackSpec } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { State } from "alchemy/State";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import {
  declareAfterPreviewDeliveryStep,
  onlyDeliveryStep,
  onlyUpdatedDeliveryStep,
} from "./preview-delivery-declaration";
import type { PreviewDeliveryTarget } from "./preview-delivery-revocation";
import { blockedFetch, previewStack } from "./preview-environment-deploy";
import {
  initialDatabaseVersion,
  type PreviewEnvironmentTarget,
  type PreviewServiceBindings,
  previewEnvironmentTarget,
} from "./preview-environment-target";
import { runPreviewDeploy } from "./preview-first-deploy";
import type { PreviewDeliveryRetirementStateOptions } from "./preview-grant-retirement-state";
import { revokePreviewDelivery } from "./preview-iam-revocation";
import {
  exactMemberDeletes,
  type PolicyGrants,
  retirementProviders,
  retireTogether,
} from "./preview-member-retirement";
import {
  initialRetirementRows,
  type RetirementRows,
  updatedRetirementRows,
} from "./preview-retirement-rows";
import { serviceProviders } from "./preview-service-deploy";

interface DeliveryInput
  extends Omit<PreviewDeliveryRetirementStateOptions, "prNumber"> {
  readonly bindings: PreviewServiceBindings;
  readonly policyEtag: string;
  readonly authorize: (owned: () => Promise<boolean>) => Promise<boolean>;
}

const grantsFor = (
  resources: PreviewEnvironmentTarget["desired"]["resources"],
  target: PreviewDeliveryTarget
): PolicyGrants => {
  if (target === "tasks-worker" || target === "scheduler-worker") {
    return new Map([
      [
        previewServiceInvokerLogicalIds[target],
        previewServiceGrantProps(resources, target),
      ],
    ]);
  }
  const grants = previewDeliveryGrantProps(
    resources,
    previewSandboxProjectNumber
  );
  if (target === "tasks-invoker") {
    return new Map(
      grants
        .filter(({ props }) => props.kind === "iam.serviceAccount")
        .map(({ logicalId, props }) => [logicalId, props])
    );
  }
  const secret = `projects/${previewSandboxProjectNumber}/secrets/${previewEnvironmentSecretId(resources.environment_id, target)}`;
  const accessors = new Set<string>(
    Object.values(previewFoundationSecrets[target].accessors)
  );
  return new Map(
    grants
      .filter(
        ({ logicalId, props }) =>
          props.kind === "secretmanager.secret" &&
          props.name === secret &&
          accessors.has(logicalId)
      )
      .map(({ logicalId, props }) => [logicalId, props])
  );
};

const onlySelected = (
  plan: Plan.Plan<undefined>,
  stack: StackSpec<undefined>,
  step: PreviewDeliveryStep,
  members: PolicyGrants,
  rows: RetirementRows
) =>
  step.rows.length === members.size &&
  step.rows.every((row) => members.has(row.logicalId)) &&
  (rows === initialRetirementRows ? onlyDeliveryStep : onlyUpdatedDeliveryStep)(
    plan,
    stack,
    step
  ) &&
  exactMemberDeletes(plan, members);

const selected = ({ stepId, policyEtag, authorize }: DeliveryInput) => {
  const step = previewDeliveryStep(stepId);
  if (
    step?.kind !== "grant" ||
    !(authorize instanceof Function) ||
    !isIamPolicyEtag(policyEtag)
  )
    return;
  const target = step.target;
  if (
    target === "tasks-worker" ||
    target === "scheduler-worker" ||
    target === "database" ||
    target === "settings" ||
    target === "tasks-invoker"
  ) {
    return { step, target } as const;
  }
};

const retire = Effect.fn("RetirePreviewDelivery")(function* (
  input: DeliveryInput,
  rows: RetirementRows
) {
  const copy = { ...input };
  const action = selected(copy);
  if (!action) return;
  const { step, target } = action;
  const { accessToken, request, generations, policyEtag, authorize } = copy;
  const bindings = structuredClone(copy.bindings);
  const scope = yield* previewEnvironmentTarget(bindings);
  if (scope.databaseVersion !== initialDatabaseVersion) return;
  const { resources } = scope.desired;
  const prNumber = Number(resources.pr_number);
  const stack = previewStack(prNumber);
  const provider = { prNumber, accessToken, request };
  const state = yield* rows.delivery({
    ...provider,
    generations,
    stepId: step.id,
  });
  const members = grantsFor(resources, target);
  const removal = yield* retireTogether(members, state, (held) =>
    revokePreviewDelivery({
      ...provider,
      target,
      policyEtag,
      authorize: async () => (await authorize(held)) === true && held(),
    })
  );
  const applied = yield* Effect.gen(function* () {
    yield* declareAfterPreviewDeliveryStep(bindings, step.id);
    const plan = yield* Plan.make(stack);
    if (!onlySelected(plan, stack, step, members, rows)) return false;
    yield* apply(plan);
    return true;
  }).pipe(
    Effect.provideService(State, Effect.succeed(removal.guarded)),
    Effect.provide(
      serviceProviders(accessToken, retirementProviders(removal.remove))
    ),
    GcpRetry.none,
    Effect.provideService(FetchHttpClient.Fetch, blockedFetch),
    Effect.provideService(Stage, stack.stage),
    Effect.provideService(Stack, stack)
  );
  if (!applied) return;
  const result = yield* state.verifiedGenerations;
  const etag = removal.policyEtag();
  return result && etag
    ? Object.freeze({ generations: result, policyEtag: etag })
    : undefined;
});

export const applyDeliveryRetirement = (input: DeliveryInput) =>
  runPreviewDeploy(retire(input, initialRetirementRows));

export const applyUpdatedDeliveryRetirement = (input: DeliveryInput) =>
  runPreviewDeploy(retire(input, updatedRetirementRows));
