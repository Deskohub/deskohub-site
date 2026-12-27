// Retire one physical leaf. No stock delete is used: it may retry a
// conflict, drop a missing resource or also remove a build repository.
import * as IAM from "@alchemy.run/gcp/IAM";
import { Service } from "@alchemy.run/gcp/Run/Service";
import {
  type PreviewDeliveryStep,
  previewAccountLogicalIds,
  previewDeliveryStep,
  previewEnvironmentSecretId,
  previewFoundationSecrets,
  previewServiceGrantProps,
  previewServiceLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import * as GcpRetry from "@distilled.cloud/gcp/Retry";
import { apply } from "alchemy/Apply";
import * as Plan from "alchemy/Plan";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { State } from "alchemy/State";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as Schema from "effect/Schema";
import {
  declareAfterPreviewDeliveryStep,
  onlyDeliveryStep,
  onlyUpdatedDeliveryStep,
} from "./preview-delivery-declaration";
import { blockedFetch, previewStack } from "./preview-environment-deploy";
import { previewEnvironmentServiceProps } from "./preview-environment-service-props";
import {
  initialDatabaseVersion,
  type PreviewEnvironmentTarget,
  type PreviewServiceBindings,
  previewEnvironmentTarget,
} from "./preview-environment-target";
import { runPreviewDeploy } from "./preview-first-deploy";
import type { PreviewDeliveryRetirementStateOptions } from "./preview-grant-retirement-state";
import {
  confirmLeafAbsence,
  leafRemovalProviders,
  previewSecretRemoval,
} from "./preview-leaf-provider";
import {
  removeOnce,
  selectedLeaf,
  selectedUpdatedLeaf,
} from "./preview-leaf-retirement";
import { previewProviderHttp } from "./preview-provider-http";
import {
  initialRetirementRows,
  type RetirementRows,
  updatedRetirementRows,
} from "./preview-retirement-rows";
import { serviceProviders } from "./preview-service-deploy";

interface Operation
  extends Omit<PreviewDeliveryRetirementStateOptions, "prNumber"> {
  readonly bindings: PreviewServiceBindings;
  readonly identity: string;
  readonly remove: (owned: () => Promise<boolean>) => Promise<boolean>;
}

const serviceContract = (
  target: PreviewEnvironmentTarget,
  role: string,
  identity: string,
  generation: string
) => {
  if (role !== "api" && role !== "tasks-worker" && role !== "scheduler-worker")
    return;
  const { resources } = target.desired;
  const { name } = previewServiceGrantProps(resources, role);
  const props = previewEnvironmentServiceProps(role, target);
  const revision = Schema.Literals([
    props.template.revision,
    `${name}/revisions/${props.template.revision}`,
  ]);
  return {
    id: previewServiceLogicalIds[role],
    type: Service.Type,
    url: `https://run.googleapis.com/v2/${name}`,
    props: { ...props, isExternal: true },
    attributes: Schema.is(
      Schema.Struct({
        name: Schema.Literal(name),
        uid: Schema.Literal(identity),
        serviceId: Schema.Literal(props.serviceId),
        location: Schema.Literal(props.location),
        project: Schema.Literal(resources.project),
        serviceAccount: Schema.Literal(props.template.serviceAccount),
        invokerIamDisabled: Schema.Literal(false),
        managedServiceAccount: Schema.Literal(false),
        reconciling: Schema.Literal(false),
        iamGrants: Schema.Tuple([]),
        generation: Schema.Literal(generation),
        terminalConditionState: Schema.Literal("CONDITION_SUCCEEDED"),
        latestCreatedRevision: revision,
        latestReadyRevision: revision,
      })
    ),
  };
};

const accountContract = (
  target: PreviewEnvironmentTarget,
  role: string,
  identity: string
) => {
  const { resources } = target.desired;
  const item = Object.entries(previewAccountLogicalIds).find(
    ([key]) => key === role
  );
  const email = Object.entries(resources.service_accounts).find(
    ([key]) => key === role
  )?.[1];
  if (!email || !item) return;
  const accountId = email.slice(0, email.indexOf("@"));
  const project = resources.project;
  const parent = `projects/${project}/serviceAccounts`;
  return {
    id: item[1],
    type: IAM.ServiceAccount.Type,
    url: `https://iam.googleapis.com/v1/${parent}/${encodeURIComponent(email)}`,
    props: { accountId, project },
    attributes: Schema.is(
      Schema.Struct({
        accountId: Schema.Literal(accountId),
        email: Schema.Literal(email),
        project: Schema.Literal(project),
        name: Schema.Literal(`${parent}/${email}`),
        uniqueId: Schema.Literal(identity),
        disabled: Schema.optionalKey(Schema.Literal(false)),
        displayName: Schema.optionalKey(Schema.Literal("")),
        iamGrants: Schema.optionalKey(Schema.Tuple([])),
      })
    ),
  };
};

const secretContract = (
  target: PreviewEnvironmentTarget,
  purpose: string,
  identity: string
) => {
  if (purpose !== "database" && purpose !== "settings") return;
  return previewSecretRemoval(
    target.desired.resources,
    previewFoundationSecrets[purpose].secret,
    previewEnvironmentSecretId(target.desired.environment_id, purpose),
    identity
  );
};

const removalContract = (
  step: PreviewDeliveryStep,
  target: PreviewEnvironmentTarget,
  identity: string,
  generation: string
) => {
  switch (step.kind) {
    case "service":
      return serviceContract(target, step.target, identity, generation);
    case "account":
      return accountContract(target, step.target, identity);
    case "secret":
      return secretContract(target, step.target, identity);
    case "grant":
      return undefined;
  }
};
const select = Effect.fn("PreviewDelivery.selectLeaf")(function* (
  input: Operation,
  generation: string
) {
  const step = previewDeliveryStep(input.stepId);
  if (
    step?.rows.length !== 1 ||
    !(input.remove instanceof Function) ||
    !Schema.is(Schema.NonEmptyString)(input.identity)
  )
    return;
  const bindings = structuredClone(input.bindings);
  const scope = yield* previewEnvironmentTarget(bindings);
  if (scope.databaseVersion !== initialDatabaseVersion) return;
  const contract = removalContract(step, scope, input.identity, generation);
  if (!contract || contract.id !== step.rows[0]?.logicalId) return;
  return {
    step,
    bindings,
    contract,
    prNumber: Number(scope.desired.resources.pr_number),
  };
});

const validUpdatedGeneration = Schema.is(
  Schema.String.check(Schema.isPattern(/^(?:[2-9]|[1-9][0-9]{1,2}|1000)$/))
);

const retire = Effect.fn("PreviewDelivery.retireLeaf")(function* (
  input: Operation,
  rows: RetirementRows,
  generation: string
) {
  const copy = { ...input };
  if (rows === updatedRetirementRows && !validUpdatedGeneration(generation))
    return;
  const action = yield* select(copy, generation);
  if (!action) return;
  const { step, bindings, contract, prNumber } = action;
  const { accessToken, request, generations, remove } = copy;
  const provider = { prNumber, accessToken, request };
  const http = previewProviderHttp(provider, () => "Removal not verified");
  if (!http) return;
  const state = yield* rows.delivery({
    ...provider,
    generations,
    stepId: step.id,
  });
  const absent = confirmLeafAbsence(http, contract.url);
  const { foundation, services } = leafRemovalProviders(
    removeOnce(contract, state, remove, absent)
  );
  const stack = previewStack(prNumber);
  const applied = yield* Effect.gen(function* () {
    yield* declareAfterPreviewDeliveryStep(bindings, step.id);
    const plan = yield* Plan.make(stack);
    const item = plan.deletions[contract.id];
    if (
      !(
        rows === initialRetirementRows
          ? onlyDeliveryStep
          : onlyUpdatedDeliveryStep
      )(plan, stack, step) ||
      !item ||
      !(
        rows === updatedRetirementRows && step.kind === "service"
          ? selectedUpdatedLeaf
          : selectedLeaf
      )(item, contract)
    )
      return false;
    yield* apply(plan);
    return true;
  }).pipe(
    Effect.provideService(State, Effect.succeed(state)),
    Effect.provide(serviceProviders(accessToken, foundation, services)),
    GcpRetry.none,
    Effect.provideService(FetchHttpClient.Fetch, blockedFetch),
    Effect.provideService(Stage, stack.stage),
    Effect.provideService(Stack, stack)
  );
  if (!applied) return;
  const result = yield* state.verifiedGenerations;
  return result ? Object.freeze({ generations: result }) : undefined;
});

export const applyDeliveryOperation = (input: Operation) =>
  runPreviewDeploy(retire(input, initialRetirementRows, "1"));

export const applyUpdatedDeliveryOperation = (
  input: Operation & { readonly serviceGeneration: string }
) =>
  runPreviewDeploy(
    retire(input, updatedRetirementRows, input.serviceGeneration)
  );
