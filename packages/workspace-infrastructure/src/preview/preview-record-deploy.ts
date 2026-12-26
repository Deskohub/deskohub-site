// One protected apply of a PR's separate record stack. The first step
// creates an ungranted container. Installation and version verification
// happen outside Alchemy. Every later step only adds the next readers.
import { Member } from "@alchemy.run/gcp/IAM";
import { Secret } from "@alchemy.run/gcp/SecretManager";
import { ownDataFields } from "@deskohub/workspace-cloud-run/data-fields";
import {
  previewRecordPlan,
  previewRecordStack,
} from "@deskohub/workspace-cloud-run/preview-environment";
import * as GcpRetry from "@distilled.cloud/gcp/Retry";
import { apply } from "alchemy/Apply";
import * as Plan from "alchemy/Plan";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { State } from "alchemy/State";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { FetchHttpClient } from "effect/http";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { previewDeploymentAccessProvider } from "./preview-deployment-access";
import { previewDeploymentContainerProvider } from "./preview-deployment-container";
import {
  declarePreviewDeploymentSecrets,
  type PreviewDeploymentRecord,
  type PreviewRecordPlan,
} from "./preview-deployment-secret";
import type { PreviewDirectGrantReadBack } from "./preview-direct-grant-policy";
import {
  pendingWrite,
  previewStack,
  resourcesOfType,
} from "./preview-environment-deploy";
import {
  type FirstCreateFailure,
  holdPreviewRecordStage,
  makeFirstCreateState,
} from "./preview-first-create-state";
import { onlyNewResources, runPreviewDeploy } from "./preview-first-deploy";
import {
  type PreviewProviderInput,
  previewProviderFields,
} from "./preview-provider-http";
import { serviceProviders } from "./preview-service-deploy";

interface RecordApply extends PreviewProviderInput {
  readonly stateAccessToken: Redacted.Redacted<string>;
  /** The complete ordered stage after this step, including the previous
   * deployment whenever its services still need a reader. */
  readonly deployments: ReadonlyArray<PreviewDeploymentRecord>;
  readonly generations: Readonly<Record<string, string>>;
  readonly policyEtag?: string;
  readonly authorize: (
    logicalId: string,
    owned: () => Promise<boolean>,
    previous?: PreviewDirectGrantReadBack
  ) => Promise<boolean>;
}

const failures = {
  scope: "Invalid preview record stage",
  unreadable: "Could not read the preview record stage",
  foreign: "Unexpected preview record row",
  malformed: "Invalid preview record row",
  changing: "The preview record stage changed",
  unwritable: "Could not write the preview record stage",
  conflict: "A preview record row changed outside this apply",
  closed: "The preview record stage is closed after an uncertain write",
  undeletable: "Could not release the preview record lease",
} as const satisfies Record<FirstCreateFailure, string>;

export const previewRecordTypes = (plan: PreviewRecordPlan) =>
  Object.fromEntries(
    plan.records.flatMap(({ identity, readers }) => [
      [identity.logicalIds.secret, Secret.Type],
      ...readers.map((reader) => [identity.logicalIds[reader], Member.Type]),
    ])
  );

const transition = (prNumber: number, desired: PreviewRecordPlan) => {
  const deployments = desired.records.map(({ deploymentId, phase }) => ({
    deploymentId,
    phase,
  }));
  const next = deployments.at(-1);
  if (!next) return;
  const { phase, deploymentId } = next;
  const previous = deployments.slice(0, -1);
  // The ungranted old container exists only between retirement steps.
  // Finish that removal before granting the replacement any more access.
  if (previous.some((record) => record.phase !== "services")) return;
  if (phase !== "empty")
    previous.push({
      deploymentId,
      phase: phase === "services" ? "empty" : "services",
    });
  const before = previewRecordPlan(prNumber, previous);
  const settled = previewRecordTypes(before);
  const logicalIds = desired.logicalIds.filter(
    (id) => !Object.hasOwn(settled, id)
  );
  const newEdges = Object.fromEntries(
    desired.records.flatMap(({ dependents }) =>
      Object.entries(dependents)
        .filter(([id]) => Object.hasOwn(settled, id))
        .map(([id, children]) => [
          id,
          children.filter((child) => logicalIds.includes(child)),
        ])
    )
  );
  const leafType = phase === "empty" ? Secret.Type : Member.Type;
  return {
    deployments,
    phase,
    deploymentId,
    settled,
    additions: resourcesOfType(logicalIds, leafType),
    spec: {
      id: "deskohub-preview-record",
      userAgent: "deskohub-preview-record",
      stack: previewRecordStack,
      failures,
      logicalIds,
      settled: newEdges,
      leafType,
    },
  };
};

const deploy = Effect.fn("PreviewRecord.deploy")(function* (
  input: RecordApply,
  desired: PreviewRecordPlan
) {
  const {
    prNumber,
    accessToken,
    stateAccessToken,
    request,
    generations,
    authorize: approve,
    policyEtag,
  } = input;
  const step = transition(prNumber, desired);
  if (!step || (step.phase === "empty") === Object.hasOwn(input, "policyEtag"))
    return;
  const { deploymentId, phase, settled, additions, spec, deployments } = step;
  const stack = { ...previewStack(prNumber), name: previewRecordStack };
  const state = yield* makeFirstCreateState(spec, {
    prNumber,
    accessToken: stateAccessToken,
    request,
    generations,
  });
  const held = yield* pendingWrite(state);
  const authorize = async (
    id: string,
    previous?: PreviewDirectGrantReadBack
  ) => {
    if (!Object.hasOwn(additions, id) || !(await held(id))) return false;
    let active = true;
    const owned = async () => active && (await held(id)) && active;
    try {
      return (await approve(id, owned, previous)) === true && (await owned());
    } finally {
      active = false;
    }
  };
  const scope = { prNumber, deploymentId, accessToken, request, authorize };
  const provider =
    phase === "empty"
      ? previewDeploymentContainerProvider(scope)
      : policyEtag &&
        previewDeploymentAccessProvider({ ...scope, phase, policyEtag });
  if (!provider) return;
  const applied = yield* Effect.gen(function* () {
    yield* declarePreviewDeploymentSecrets(prNumber, deployments);
    const plan = yield* Plan.make(stack);
    if (
      !provider.planned() ||
      !onlyNewResources(plan, stack, additions, settled, "checked")
    )
      return false;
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
  // The lease or any row can change while the final upload is in flight.
  if (!applied || !(yield* state.ownsStage)) return;
  const rows = state.confirmed();
  const result = provider.confirmed();
  if (!rows || !result) return;
  return Predicate.isString(result)
    ? Object.freeze({ generations: rows, policyEtag: result })
    : Object.freeze({ generations: rows, container: result });
});

export const recordStageFields = {
  prNumber: previewProviderFields.prNumber,
  request: previewProviderFields.request,
  stateAccessToken: previewProviderFields.accessToken,
  deployments: Schema.declare((value): value is RecordApply["deployments"] =>
    Array.isArray(value)
  ),
  generations: Schema.Record(Schema.String, Schema.String),
};

const decodeRequest = Schema.decodeUnknownOption(
  Schema.Struct({
    ...recordStageFields,
    accessToken: previewProviderFields.accessToken,
    policyEtag: Schema.optionalKey(Schema.String),
    authorize: Schema.declare((value): value is RecordApply["authorize"] =>
      Predicate.isFunction(value)
    ),
  }),
  { onExcessProperty: "error" }
);

export const applyPreviewRecord = async (input: RecordApply) => {
  try {
    const data = ownDataFields(input);
    if (!data) return;
    const generations = ownDataFields(data.generations);
    if (!generations) return;
    const result = decodeRequest({ ...data, generations });
    if (Option.isNone(result)) return;
    const options = result.value;
    if (
      Redacted.value(options.accessToken) ===
      Redacted.value(options.stateAccessToken)
    )
      return;
    const desired = previewRecordPlan(options.prNumber, options.deployments);
    return await runPreviewDeploy(deploy(options, desired));
  } catch {
    return;
  }
};

type InstallationStage = Pick<RecordApply, keyof typeof recordStageFields>;
const decodeInstallation = Schema.decodeUnknownOption(
  Schema.Struct(recordStageFields),
  { onExcessProperty: "error" }
);

/** Keep the Alchemy lease around one installation attempt. The caller
 * must also verify the account and provider state before each write. */
export const withPreviewRecordLease = async <A>(
  input: InstallationStage,
  install: (owned: () => Promise<boolean>) => Promise<A>
) => {
  try {
    const data = ownDataFields(input);
    if (!data || !Predicate.isFunction(install)) return;
    const generations = ownDataFields(data.generations);
    if (!generations) return;
    const result = decodeInstallation({ ...data, generations });
    if (Option.isNone(result)) return;
    const { prNumber, deployments, stateAccessToken, request } = result.value;
    const plan = previewRecordPlan(prNumber, deployments);
    if (plan.records.at(-1)?.phase !== "empty") return;
    return await runPreviewDeploy(
      Effect.gen(function* () {
        const check = yield* holdPreviewRecordStage(
          {
            prNumber,
            accessToken: stateAccessToken,
            request,
            generations: result.value.generations,
          },
          plan,
          failures
        );
        if (!check) return;
        const run = Effect.runPromiseExitWith(yield* Effect.context());
        let active = true;
        const owned = async () => {
          if (!active) return false;
          const held = await run(check.owned);
          return active && Exit.isSuccess(held) && held.value === true;
        };
        const installed = yield* Effect.tryPromise(() => install(owned)).pipe(
          Effect.timeout("11 minutes"),
          Effect.ensuring(
            Effect.sync(() => {
              active = false;
            })
          )
        );
        if (!(yield* check.owned)) return;
        return installed;
      })
    );
  } catch {
    return;
  }
};
