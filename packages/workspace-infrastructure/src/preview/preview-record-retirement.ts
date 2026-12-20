// Plan a single withdrawal, with the full surviving record graph present.
// No account or environment resource is declared in this stack.
import { ownDataFields } from "@deskohub/workspace-cloud-run/data-fields";
import {
  previewRecordRemoval,
  previewRecordStack,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { isIamPolicyEtag } from "@deskohub/workspace-cloud-run/preview-provider";
import * as GcpRetry from "@distilled.cloud/gcp/Retry";
import { apply } from "alchemy/Apply";
import * as Plan from "alchemy/Plan";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { State } from "alchemy/State";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { verifyReplacementAccess } from "../../../../.github/actions/workspace-backend-preview/replacement-access.mjs";
import { declarePreviewDeploymentSecrets } from "./preview-deployment-secret";
import { blockedFetch, previewStack } from "./preview-environment-deploy";
import {
  onlyRetainedResources,
  runPreviewDeploy,
} from "./preview-first-deploy";
import { revokePreviewDeploymentAccess } from "./preview-iam-revocation";
import {
  confirmLeafAbsence,
  leafRemovalProviders,
  previewSecretRemoval,
} from "./preview-leaf-provider";
import { removeOnce, selectedLeaf } from "./preview-leaf-retirement";
import {
  exactMemberDeletes,
  type PolicyGrants,
  retirementProviders,
  retireTogether,
} from "./preview-member-retirement";
import {
  previewProviderFields,
  previewProviderHttp,
} from "./preview-provider-http";
import { providerTimestampPattern } from "./preview-provider-time";
import { previewRecordTypes, recordStageFields } from "./preview-record-deploy";
import { makePreviewRecordRetirementState } from "./preview-record-retirement-state";
import { previewEtagPattern } from "./preview-secret-identity";
import { serviceProviders } from "./preview-service-deploy";

type AuthorizedStep = (owned: () => Promise<boolean>) => Promise<boolean>;
const action = Schema.declare((fn): fn is AuthorizedStep =>
  Predicate.isFunction(fn)
);
const common = {
  ...recordStageFields,
  accessToken: previewProviderFields.accessToken,
  replacement: Schema.optionalKey(
    Schema.Struct({
      accessToken: previewProviderFields.accessToken,
      deploymentId: Schema.String,
      createTime: Schema.String.check(
        Schema.isPattern(providerTimestampPattern)
      ),
      etag: Schema.String.check(Schema.isPattern(previewEtagPattern)),
      policyEtag: Schema.String.check(Schema.makeFilter(isIamPolicyEtag)),
    })
  ),
};
const removal = Schema.Union([
  Schema.Struct({
    ...common,
    remove: Schema.Literals(["services", "frontend"]),
    policyEtag: Schema.String,
    authorize: action,
  }),
  Schema.Struct({
    ...common,
    remove: Schema.Literal("container"),
    secretEtag: Schema.String.check(Schema.isPattern(previewEtagPattern)),
    deleteContainer: action,
  }),
]);
const decode = Schema.decodeUnknownOption(removal, {
  onExcessProperty: "error",
});
type Input = typeof removal.Type;
type Steps = ReturnType<typeof previewRecordRemoval>;
type RecordState = Effect.Success<
  ReturnType<typeof makePreviewRecordRetirementState>
>;

// The replacement's rows cannot show an out-of-band provider change.
// Use its approved metadata and a separate reader, never a writer, to
// check the container and the exact service policy around each decision.
const replacementCheck = (input: Input, before: Steps["before"]) => {
  const next = before.records[1];
  const pin = input.replacement;
  if (!next) return pin ? undefined : async () => true;
  if (!pin || pin.deploymentId !== next.deploymentId || next.phase === "empty")
    return;
  const accessToken = Redacted.value(pin.accessToken);
  if (
    accessToken === Redacted.value(input.accessToken) ||
    accessToken === Redacted.value(input.stateAccessToken)
  )
    return;
  const { phase } = next;
  return () =>
    verifyReplacementAccess({
      ...pin,
      accessToken,
      phase,
      prNumber: input.prNumber,
      request: input.request,
    });
};

const operation = Effect.fn("PreviewRecord.removal")(function* (
  input: Input,
  steps: Steps,
  state: RecordState,
  replacementStands: () => Promise<boolean>
) {
  const { accessToken, prNumber, request, remove } = input;
  const { before, retired } = steps;
  const record = before.records[0];
  if (!record) return;
  const { identity, deploymentId } = record;
  const provider = { accessToken, prNumber, request };
  const stillOwned = (held: () => Promise<boolean>) =>
    input.replacement
      ? async () =>
          (await held()) && (await replacementStands()) && (await held())
      : held;
  if (remove === "container") {
    const http = previewProviderHttp(
      provider,
      () => "Record removal unverified"
    );
    if (!http) return;
    const contract = previewSecretRemoval(
      before.resources,
      identity.logicalIds.secret,
      identity.secretId,
      input.secretEtag
    );
    if (retired.length !== 1 || retired[0] !== contract.id) return;
    const absent = confirmLeafAbsence(http, contract.url);
    const { foundation, services } = leafRemovalProviders(
      removeOnce(
        contract,
        state,
        async (held) => {
          const owned = stillOwned(held);
          return (await owned()) && input.deleteContainer(owned);
        },
        absent
      )
    );
    return {
      state,
      providers: serviceProviders(accessToken, foundation, services),
      accepts: (plan: Plan.Plan<undefined>) => {
        const item = plan.deletions[contract.id];
        return !!item && selectedLeaf(item, contract);
      },
      result: (generations: Readonly<Record<string, string>>) =>
        Object.freeze({ generations }),
    };
  }
  const { authorize, policyEtag } = input;
  const roles =
    remove === "frontend"
      ? (["frontend"] as const)
      : (["api", "worker"] as const);
  const grants: PolicyGrants = new Map(
    roles.map((role) => [
      identity.logicalIds[role],
      {
        kind: "secretmanager.secret",
        name: identity.name,
        role: "roles/secretmanager.secretAccessor",
        member:
          role === "frontend"
            ? identity.principal
            : `serviceAccount:${before.resources.service_accounts[role]}`,
      },
    ])
  );
  if (grants.size !== retired.length || retired.some((id) => !grants.has(id)))
    return;
  const policy = yield* retireTogether(grants, state, (held) =>
    revokePreviewDeploymentAccess({
      ...provider,
      remove,
      policyEtag,
      deploymentId,
      authorize: async () => {
        let active = true;
        const check = stillOwned(held);
        const owned = async () => active && (await check()) && active;
        try {
          return (
            (await owned()) &&
            (await authorize(owned)) === true &&
            (await owned())
          );
        } finally {
          active = false;
        }
      },
    })
  );
  return {
    state: policy.guarded,
    providers: serviceProviders(
      accessToken,
      retirementProviders(policy.remove)
    ),
    accepts: (plan: Plan.Plan<undefined>) => exactMemberDeletes(plan, grants),
    result: (generations: Readonly<Record<string, string>>) => {
      const etag = policy.policyEtag();
      return etag
        ? Object.freeze({ generations, policyEtag: etag })
        : undefined;
    },
  };
});

const declarations = (plan: Steps["before"]) =>
  plan.records.map(({ deploymentId, phase }) => ({ deploymentId, phase }));
const retire = Effect.fn("PreviewRecord.retire")(function* (
  input: Input,
  steps: Steps
) {
  const { before, after, retired } = steps;
  const { prNumber, generations, stateAccessToken, request, remove } = input;
  const stack = { ...previewStack(prNumber), name: previewRecordStack };
  const replacementStands = replacementCheck(input, before);
  if (!replacementStands || !(yield* Effect.promise(replacementStands))) return;
  const state = yield* makePreviewRecordRetirementState({
    prNumber,
    generations,
    request,
    remove,
    deployments: declarations(before),
    accessToken: stateAccessToken,
  });
  const step = yield* operation(input, steps, state, replacementStands);
  if (!step) return;
  const applied = yield* Effect.gen(function* () {
    yield* declarePreviewDeploymentSecrets(prNumber, declarations(after));
    const plan = yield* Plan.make(stack);
    if (
      !onlyRetainedResources(
        plan,
        stack,
        previewRecordTypes(after),
        retired.length
      ) ||
      !step.accepts(plan)
    )
      return false;
    yield* apply(plan);
    return true;
  }).pipe(
    Effect.provideService(State, Effect.succeed(step.state)),
    Effect.provide(step.providers),
    GcpRetry.none,
    Effect.provideService(FetchHttpClient.Fetch, blockedFetch),
    Effect.provideService(Stage, stack.stage),
    Effect.provideService(Stack, stack)
  );
  if (!applied || !(yield* Effect.promise(replacementStands))) return;
  const result = yield* state.verifiedGenerations;
  return result ? step.result(result) : undefined;
});

export const applyPreviewRecordRemoval = async (input: Input) => {
  try {
    const data = ownDataFields(input);
    if (!data) return;
    const generations = ownDataFields(data.generations);
    if (!generations) return;
    if (Object.hasOwn(data, "replacement")) {
      const replacement = ownDataFields(data.replacement);
      if (!replacement) return;
      data.replacement = replacement;
    }
    const result = decode({ ...data, generations });
    if (Option.isNone(result)) return;
    const options = result.value;
    if (
      Redacted.value(options.accessToken) ===
        Redacted.value(options.stateAccessToken) ||
      (options.remove !== "container" && !isIamPolicyEtag(options.policyEtag))
    )
      return;
    const steps = previewRecordRemoval(
      options.prNumber,
      options.deployments,
      options.remove
    );
    return await runPreviewDeploy(retire(options, steps));
  } catch {
    return;
  }
};
