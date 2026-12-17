// The database secret of one PR's on-demand preview environment, as an
// Alchemy declaration for the per-PR stack. Only offline tests apply it.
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
  previewDatabaseSecretLogicalIds,
  previewEnvironmentSecretId,
  sandboxSecretIdFromName,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { adopt } from "alchemy/AdoptPolicy";
import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";

import { previewRuntimeMember } from "./preview-environment-accounts";
import {
  declarePreviewEnvironmentQueues,
  declarePreviewEnvironmentQueuesAfterDrain,
  type PreviewQueueMode,
  type PreviewQueueTopic,
} from "./preview-environment-queues";

type PreviewQueueFoundation = Effect.Success<
  ReturnType<typeof declarePreviewEnvironmentQueues>
>;

/** Declares the database secret and its accessors on declared queues. */
const declareDatabase = Effect.fn("PreviewEnvironmentDatabase.declareSecret")(
  function* (foundation: PreviewQueueFoundation) {
    const { resources, accounts } = foundation;
    const secretId = previewEnvironmentSecretId(
      resources.environment_id,
      "database"
    );

    const databaseSecret = yield* Secret(
      previewDatabaseSecretLogicalIds.secret,
      {
        secretId,
        replication: {
          userManaged: { replicas: [{ location: resources.region }] },
        },
      }
    );
    // Never grant access on a secret other than this PR's own.
    const secretName = Output.map(databaseSecret.name, (name) => {
      if (sandboxSecretIdFromName(name) !== secretId) {
        throw new Error("Unexpected preview database secret");
      }
      return name;
    });

    const databaseAccessors = yield* Effect.all(
      Record.map(previewDatabaseSecretLogicalIds.accessors, (id, accessor) =>
        IAM.Member(id, {
          kind: "secretmanager.secret",
          name: secretName,
          role: "roles/secretmanager.secretAccessor",
          member: previewRuntimeMember(resources, accounts, accessor),
        })
      )
    );

    return { ...foundation, databaseSecret, databaseAccessors };
  },
  adopt(false)
);

/**
 * Declares one PR's queues, accounts and database secret, at the top level
 * of the per-PR stack. The accessor grants stay while draining: queued work
 * still needs the database. The secret and its grants are never adopted,
 * even under an ambient adopt policy such as `--adopt`.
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
  return yield* declareDatabase(
    yield* declarePreviewEnvironmentQueues({ prNumber, mode })
  );
}, adopt(false));

/**
 * Declares the same database secret and accessors as
 * `declarePreviewEnvironmentDatabase` while draining, on top of
 * `declarePreviewEnvironmentQueuesAfterDrain`: only the `remaining` suffix of
 * the queues stays. An invalid suffix refuses before any declaration.
 */
export const declarePreviewEnvironmentDatabaseAfterDrain = Effect.fn(
  "PreviewEnvironmentDatabase.declareAfterDrain"
)(function* ({
  prNumber,
  remaining,
}: {
  readonly prNumber: number;
  readonly remaining: ReadonlyArray<PreviewQueueTopic>;
}) {
  return yield* declareDatabase(
    yield* declarePreviewEnvironmentQueuesAfterDrain({ prNumber, remaining })
  );
}, adopt(false));
