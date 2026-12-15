import {
  desiredPreviewEnvironment,
  previewEnvironmentSecretId,
} from "@deskohub/workspace-cloud-run/preview-environment";
import {
  PreviewCommitSha,
  PreviewDeploymentId,
  PreviewNeonBranchId,
  PreviewRuntimeBinding,
} from "@deskohub/workspace-cloud-run/preview-generation";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { deskohubRepositoryId } from "./preview-environment-accounts";

// Project only the bindings needed for the complete desired stack. The plan's
// change list is never a source of service names or a partial resource set.
const bindings = Schema.Struct({
  approval: Schema.Struct({
    repository_id: Schema.Literal(String(deskohubRepositoryId)),
    pr_number: Schema.String.check(Schema.isPattern(/^[1-9][0-9]{0,8}$/)),
    head_sha: PreviewCommitSha,
    head_ref: Schema.String.check(
      Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/)
    ),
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
export const previewEnvironmentTarget = Effect.fn(
  "PreviewEnvironmentServices.target"
)(
  function* (input: PreviewServiceBindings) {
    const { approval, rollout, database } =
      yield* Schema.decodeEffect(bindings)(input);
    const desired = yield* Effect.try(() =>
      desiredPreviewEnvironment(approval)
    );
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
  },
  Effect.mapError(() => "Invalid preview service bindings"),
  Effect.orDie
);
