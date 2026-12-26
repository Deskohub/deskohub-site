// The runtime secrets of a PR's Vercel deployments, as the Alchemy
// declaration of the PR's record stack. Only offline tests apply it.
//
// The record stack (`previewRecordStack`) shares the per-PR state bucket and
// the PR's stage with its environment stack, but declares nothing else: no
// account, so adding or retiring a deployment's secret never changes an
// environment row or an account's downstream edges. Each secret is a
// container alone: no version, payload, database URL, controller signer or
// frontend origin passes through it. Each sits at the top level of the stack
// under logical IDs derived from the deployment, at the secret ID derived
// from the PR's environment ID and the deployment, replicated only in the
// environment's region. Each phase adds access on its own secret alone:
// `empty` grants nothing, `services` lets the PR's API and worker runtimes
// read it, and `frontend` also lets exactly that deployment's federated
// principal read it. No record depends on another.

import * as IAM from "@alchemy.run/gcp/IAM";
import { Secret } from "@alchemy.run/gcp/SecretManager";
import {
  previewFrontendPool,
  previewFrontendProvider,
  previewRecordPlan,
  previewRecordStack,
  sandboxSecretIdFromName,
} from "@deskohub/workspace-cloud-run/preview-environment";
import * as Alchemy from "alchemy";
import { adopt } from "alchemy/AdoptPolicy";
import * as Output from "alchemy/Output";
import { Stack } from "alchemy/Stack";
import * as Effect from "effect/Effect";

/** How much access one deployment's runtime secret grants. */
export type PreviewDeploymentSecretPhase = "empty" | "services" | "frontend";

/** One deployment's entry in the record stack, oldest first. */
export interface PreviewDeploymentRecord {
  readonly deploymentId: string;
  readonly phase: PreviewDeploymentSecretPhase;
}

/** The whole record stack's plan, as `previewRecordPlan` derives it. */
export type PreviewRecordPlan = ReturnType<typeof previewRecordPlan>;

type PlannedRecord = PreviewRecordPlan["records"][number];
type PreviewReader = "api" | "worker";

const accessorRole = "roles/secretmanager.secretAccessor";

const refuse = (message: string) => Effect.die(new Error(message));

/** Validate the plan, the stage and the stack before registering anything. */
const checkDeclaration = Effect.fn("PreviewDeploymentSecrets.check")(function* (
  prNumber: number | string,
  deployments: ReadonlyArray<PreviewDeploymentRecord>
) {
  const plan = yield* Effect.try(() =>
    previewRecordPlan(prNumber, deployments)
  ).pipe(Effect.orDie);
  const stage = yield* Alchemy.Stage;
  const stack = yield* Stack;
  if (
    stage !== plan.resources.environment_id ||
    stage !== plan.resources.state.stage ||
    stack.stage !== stage ||
    stack.name !== previewRecordStack
  ) {
    return yield* refuse(
      "The preview deployment secrets require their PR's own record stack"
    );
  }
  for (const { deploymentId, identity } of plan.records) {
    if (
      !previewFrontendProvider.startsWith(
        `${previewFrontendPool}/providers/`
      ) ||
      identity.principal !==
        `principal://iam.googleapis.com/${previewFrontendPool}/subject/${deploymentId}`
    ) {
      return yield* refuse("Unexpected preview deployment principal");
    }
  }
  return plan;
});

/** Declares one planned record: its secret, then the readers its phase grants. */
const declareRecord = Effect.fn("PreviewDeploymentSecrets.record")(function* (
  resources: PreviewRecordPlan["resources"],
  { identity, phase }: PlannedRecord
) {
  const { logicalIds } = identity;
  const secret = yield* Secret(logicalIds.secret, {
    secretId: identity.secretId,
    replication: {
      userManaged: { replicas: [{ location: resources.region }] },
    },
  });
  // Never grant access on a secret other than this deployment's own.
  const isOwnSecret = (name: string) =>
    sandboxSecretIdFromName(name) === identity.secretId;
  const secretName = Output.map(secret.name, (name) => {
    if (!isOwnSecret(name)) {
      throw new Error("Unexpected preview deployment secret");
    }
    return name;
  });
  if (phase === "empty") {
    return { secret, accessors: {}, identity };
  }

  // The canonical runtime account, by its literal email: the record stack
  // declares no account, so no account row gains an edge.
  const readerMember = (reader: PreviewReader) =>
    `serviceAccount:${resources.service_accounts[reader]}`;
  const readerGrant = (reader: PreviewReader) =>
    IAM.Member(logicalIds[reader], {
      kind: "secretmanager.secret",
      name: secretName,
      role: accessorRole,
      member: readerMember(reader),
    });
  const readerGrants = yield* Effect.all({
    api: readerGrant("api"),
    worker: readerGrant("worker"),
  });
  if (phase === "services") {
    return { secret, accessors: readerGrants, identity };
  }

  // Admit the deployment last, once both runtimes can read the secret.
  const frontendGrant = yield* IAM.Member(logicalIds.frontend, {
    kind: "secretmanager.secret",
    name: Output.map(
      Output.all(
        secretName,
        readerGrants.api.name,
        readerGrants.api.role,
        readerGrants.api.member,
        readerGrants.worker.name,
        readerGrants.worker.role,
        readerGrants.worker.member
      ),
      ([
        name,
        apiName,
        apiRole,
        apiMember,
        workerName,
        workerRole,
        workerMember,
      ]) => {
        if (
          !isOwnSecret(apiName) ||
          !isOwnSecret(workerName) ||
          apiRole !== accessorRole ||
          workerRole !== accessorRole ||
          apiMember !== readerMember("api") ||
          workerMember !== readerMember("worker")
        ) {
          throw new Error("Unexpected preview deployment reader");
        }
        return name;
      }
    ),
    role: accessorRole,
    member: identity.principal,
  });
  return {
    secret,
    accessors: { ...readerGrants, frontend: frontendGrant },
    identity,
  };
});

/**
 * Declares the record stack of one Deskohub PR: each deployment's runtime
 * secret and the access its phase grants, in plan order. Validates the PR
 * number, the deployments, the stage and the stack before registering
 * anything. `[]` declares nothing, which retires every record. Neither a
 * secret nor any grant is ever adopted, even under an ambient adopt policy
 * such as `--adopt`.
 */
export const declarePreviewDeploymentSecrets = Effect.fn(
  "PreviewDeploymentSecrets.declare"
)(function* (
  prNumber: number | string,
  deployments: ReadonlyArray<PreviewDeploymentRecord>
) {
  const plan = yield* checkDeclaration(prNumber, deployments);
  const records = yield* Effect.forEach(plan.records, (record) =>
    declareRecord(plan.resources, record)
  );
  return { plan, records };
}, adopt(false));
