// The database secret of one PR's on-demand preview environment, as an
// Alchemy declaration for the per-PR stack. Nothing deploys it yet.
//
// The stack declares the secret container alone: no version, payload or
// connection URL passes through it, and it reads nothing from the provider.
// The secret sits at the top level of the stack under its exact logical ID,
// at the canonical ID derived from the PR's environment ID, replicated only
// in the environment's region. Only the api and worker runtimes may access
// it, through grants on this secret alone.

import * as IAM from "@alchemy.run/gcp/IAM";
import { Secret } from "@alchemy.run/gcp/SecretManager";
import {
  previewEnvironmentSecretId,
  sandboxSecretIdFromName,
} from "@deskohub/workspace-cloud-run/preview-environment";
import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";

import { previewRuntimeMember } from "./preview-environment-accounts";
import {
  declarePreviewEnvironmentQueues,
  type PreviewQueueMode,
} from "./preview-environment-queues";

/** Logical IDs of the database secret and its accessor grants. */
export const previewDatabaseSecretLogicalIds = {
  secret: "PreviewEnvironmentDatabaseSecret",
  accessors: {
    api: "PreviewEnvironmentDatabaseSecretAccessorApi",
    worker: "PreviewEnvironmentDatabaseSecretAccessorWorker",
  },
} as const;

/** The runtimes that read the database secret. */
export type PreviewDatabaseSecretAccessor =
  keyof typeof previewDatabaseSecretLogicalIds.accessors;

const accessors = [
  "api",
  "worker",
] as const satisfies ReadonlyArray<PreviewDatabaseSecretAccessor>;

/**
 * Declares one PR's queues, accounts and database secret, at the top level
 * of the per-PR stack. The accessor grants stay while draining: queued work
 * still needs the database.
 */
export const declarePreviewEnvironmentDatabase = Effect.fn(
  "PreviewEnvironmentDatabase.declare"
)(function* ({
  prNumber,
  mode,
}: {
  readonly prNumber: number;
  readonly mode: PreviewQueueMode;
}) {
  const foundation = yield* declarePreviewEnvironmentQueues({
    prNumber,
    mode,
  });
  const { resources, accounts } = foundation;
  const secretId = previewEnvironmentSecretId(
    resources.environment_id,
    "database"
  );

  const databaseSecret = yield* Secret(previewDatabaseSecretLogicalIds.secret, {
    secretId,
    replication: {
      userManaged: { replicas: [{ location: resources.region }] },
    },
  });
  // Never grant access on a secret other than this PR's own.
  const secretName = Output.map(databaseSecret.name, (name) => {
    if (sandboxSecretIdFromName(name) !== secretId) {
      throw new Error("Unexpected preview database secret");
    }
    return name;
  });

  for (const accessor of accessors) {
    yield* IAM.Member(previewDatabaseSecretLogicalIds.accessors[accessor], {
      kind: "secretmanager.secret",
      name: secretName,
      role: "roles/secretmanager.secretAccessor",
      member: previewRuntimeMember(resources, accounts, accessor),
    });
  }

  return { ...foundation, databaseSecret };
});
