import {
  desiredPreviewEnvironment,
  previewEnvironmentSecretId,
} from "@deskohub/workspace-cloud-run/preview-environment";
import {
  PreviewCommitSha,
  PreviewDeploymentId,
  PreviewNeonBranchId,
  PreviewPublicOrigin,
  PreviewRuntimeBinding,
} from "@deskohub/workspace-cloud-run/preview-generation";
import {
  deskohubRepositoryId,
  PreviewHeadRef,
} from "@deskohub/workspace-cloud-run/preview-proof-target";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

// Project only the bindings needed for the complete desired stack. The plan's
// change list is never a source of service names or a partial resource set.
const bindings = Schema.Struct({
  approval: Schema.Struct({
    repository_id: Schema.Literal(String(deskohubRepositoryId)),
    pr_number: Schema.String.check(Schema.isPattern(/^[1-9][0-9]{0,8}$/)),
    head_sha: PreviewCommitSha,
    head_ref: PreviewHeadRef,
    vercel_deployment_id: PreviewDeploymentId,
    neon_project_id: Schema.String.check(
      Schema.isPattern(/^[a-z][a-z0-9-]{0,98}[a-z0-9]$/)
    ),
    neon_branch_id: PreviewNeonBranchId,
  }),
  rollout: Schema.Struct({
    state: Schema.Literal("planned"),
    action: Schema.Literal("provision"),
    environment_id: Schema.String,
    head_sha: PreviewCommitSha,
    build_generation: Schema.String.check(
      Schema.isPattern(/^[1-9][0-9]{0,19}$/)
    ),
    deployment_id: PreviewDeploymentId,
    database_branch_id: PreviewNeonBranchId,
    image_digest: Schema.String.check(
      Schema.isPattern(/^sha256:[0-9a-f]{64}$/)
    ),
    image: Schema.String,
  }),
  database: Schema.Struct({
    secretId: Schema.String,
    endpoint: PreviewRuntimeBinding.fields.databaseEndpoint,
    version: Schema.String.check(Schema.isPattern(/^[1-9][0-9]{0,9}$/)),
    neonProjectId: Schema.String,
    neonBranchId: Schema.String,
  }),
});

const probeBindings = Schema.Struct({
  ...bindings.fields,
  state: Schema.Literal("prepared"),
  deploymentOrigin: PreviewPublicOrigin,
  // The database pin the controller found serving the reused stack. It must
  // match the separately supplied secret pin, not replace it.
  servingDatabase: Schema.Struct({
    version: bindings.fields.database.fields.version,
    endpoint: bindings.fields.database.fields.endpoint,
  }),
  rollout: Schema.Struct({
    ...bindings.fields.rollout.fields,
    action: Schema.Literal("reuse"),
    services: Schema.Tuple([]),
    queues: Schema.Tuple([]),
  }),
});

export type PreviewServiceBindings = typeof bindings.Type;

export interface PreviewEnvironmentTarget {
  readonly desired: ReturnType<typeof desiredPreviewEnvironment>;
  readonly image: string;
  readonly deploymentId: string;
  readonly neonBranchId: string;
  readonly databaseVersion: string;
  readonly databaseEndpoint: string;
}

// Structural consistency only. A future protected caller must verify the
// approval, lease, rollout and provenance of this secret version independently.
const checkedTarget = Effect.fnUntraced(function* ({
  approval,
  rollout,
  database,
}: PreviewServiceBindings | typeof probeBindings.Type) {
  const desired = yield* Effect.try(() => desiredPreviewEnvironment(approval));
  const image = `${desired.resources.image_repository}@${rollout.image_digest}`;
  if (
    rollout.environment_id !== desired.environment_id ||
    rollout.head_sha !== desired.version.head_sha ||
    rollout.deployment_id !== approval.vercel_deployment_id ||
    rollout.database_branch_id !== approval.neon_branch_id ||
    rollout.image !== image ||
    database.neonProjectId !== approval.neon_project_id ||
    database.neonBranchId !== approval.neon_branch_id ||
    database.secretId !==
      previewEnvironmentSecretId(desired.environment_id, "database")
  ) {
    return yield* Effect.fail("Inconsistent bindings");
  }
  return {
    desired,
    image,
    deploymentId: approval.vercel_deployment_id,
    neonBranchId: approval.neon_branch_id,
    databaseVersion: database.version,
    databaseEndpoint: database.endpoint,
  };
});

export const previewEnvironmentTarget = Effect.fn(
  "PreviewEnvironmentServices.target"
)(
  function* (input: PreviewServiceBindings) {
    return yield* checkedTarget(yield* Schema.decodeEffect(bindings)(input));
  },
  Effect.mapError(() => "Invalid preview service bindings"),
  Effect.orDie
);

// Only a freshly prepared reuse snapshot whose serving database matches the
// independently verified pin belongs here. Do not send the approval or
// provider credentials to the app.
export const previewProbeBinding = Effect.fn(
  "PreviewEnvironmentServices.probe"
)(
  function* (input: typeof probeBindings.Type) {
    const decoded = yield* Schema.decodeEffect(probeBindings)(input);
    const target = yield* checkedTarget(decoded);
    if (
      decoded.servingDatabase.version !== target.databaseVersion ||
      decoded.servingDatabase.endpoint !== target.databaseEndpoint
    ) {
      return yield* Effect.fail("Serving database differs from its pin");
    }
    return {
      deploymentOrigin: decoded.deploymentOrigin,
      expected: {
        prNumber: Number(target.desired.resources.pr_number),
        headRef: target.desired.branch.head_ref,
        commitSha: target.desired.version.head_sha,
        deploymentId: target.deploymentId,
        neonBranchId: target.neonBranchId,
        databaseEndpoint: target.databaseEndpoint,
      },
    };
  },
  Effect.mapError(() => "Invalid preview probe bindings")
);
