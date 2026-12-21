// The foundation secrets (database and settings) of one PR's on-demand preview
// environment, as Alchemy declarations for the per-PR stack. Only offline tests
// apply them.
//
// The stack declares each secret container alone: no version, payload, settings
// material or connection URL passes through it, and it reads nothing from the
// provider. Each secret sits at the top level of the stack under its exact
// logical ID, at the canonical ID derived from the PR's environment ID,
// replicated only in the environment's region. Only the api and worker runtimes
// may access each secret, through grants on that secret alone.

import * as IAM from "@alchemy.run/gcp/IAM";
import { Secret } from "@alchemy.run/gcp/SecretManager";
import {
  previewEnvironmentSecretId,
  previewFoundationSecrets,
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

type PreviewFoundationSecretPurpose = keyof typeof previewFoundationSecrets;

/** Declares one foundation secret container and its runtime accessors. */
const declareFoundationSecret = Effect.fn(
  "PreviewEnvironmentDatabase.declareSecret"
)(function* (
  foundation: PreviewQueueFoundation,
  purpose: PreviewFoundationSecretPurpose
) {
  const { resources, accounts } = foundation;
  const logicalIds = previewFoundationSecrets[purpose];
  const secretId = previewEnvironmentSecretId(
    resources.environment_id,
    purpose
  );

  const secret = yield* Secret(logicalIds.secret, {
    secretId,
    replication: {
      userManaged: { replicas: [{ location: resources.region }] },
    },
  });
  // Never grant access on a secret other than this PR's own.
  const secretName = Output.map(secret.name, (name) => {
    if (sandboxSecretIdFromName(name) !== secretId) {
      throw new Error(`Unexpected preview ${purpose} secret`);
    }
    return name;
  });

  const accessors = yield* Effect.all(
    Record.map(logicalIds.accessors, (id, accessor) =>
      IAM.Member(id, {
        kind: "secretmanager.secret",
        name: secretName,
        role: "roles/secretmanager.secretAccessor",
        member: previewRuntimeMember(resources, accounts, accessor),
      })
    )
  );

  return { secret, accessors };
}, adopt(false));

/** Declares the database and settings secrets and their accessors on declared queues. */
const declareSecrets = Effect.fn("PreviewEnvironmentDatabase.declareSecrets")(
  function* (foundation: PreviewQueueFoundation) {
    const { secret: databaseSecret, accessors: databaseAccessors } =
      yield* declareFoundationSecret(foundation, "database");
    const { secret: settingsSecret, accessors: settingsAccessors } =
      yield* declareFoundationSecret(foundation, "settings");

    return {
      ...foundation,
      databaseSecret,
      databaseAccessors,
      settingsSecret,
      settingsAccessors,
    };
  },
  adopt(false)
);

/**
 * Declares one PR's queues, accounts, database secret and settings secret, at
 * the top level of the per-PR stack. The accessor grants stay while draining:
 * queued work still needs the database and settings secrets. The secrets and
 * their grants are never adopted, even under an ambient adopt policy such as
 * `--adopt`.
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
  return yield* declareSecrets(
    yield* declarePreviewEnvironmentQueues({ prNumber, mode })
  );
}, adopt(false));

/**
 * Declares the same database and settings secrets and accessors as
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
  return yield* declareSecrets(
    yield* declarePreviewEnvironmentQueuesAfterDrain({ prNumber, remaining })
  );
}, adopt(false));
