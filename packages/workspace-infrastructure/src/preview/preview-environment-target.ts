import { isDeepStrictEqual } from "node:util";
import {
  desiredPreviewEnvironment,
  previewCallbackOriginFingerprint,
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
const approval = Schema.Struct({
  repository_id: Schema.Literal(String(deskohubRepositoryId)),
  pr_number: Schema.String.check(Schema.isPattern(/^[1-9][0-9]{0,8}$/)),
  head_sha: PreviewCommitSha,
  head_ref: PreviewHeadRef,
  vercel_deployment_id: PreviewDeploymentId,
  neon_project_id: Schema.String.check(
    Schema.isPattern(/^[a-z][a-z0-9-]{0,98}[a-z0-9]$/)
  ),
  neon_branch_id: PreviewNeonBranchId,
});

const plannedRollout = Schema.Struct({
  state: Schema.Literal("planned"),
  action: Schema.Literal("provision"),
  environment_id: Schema.String,
  head_sha: PreviewCommitSha,
  build_generation: Schema.String.check(Schema.isPattern(/^[1-9][0-9]{0,19}$/)),
  deployment_id: PreviewDeploymentId,
  database_branch_id: PreviewNeonBranchId,
  image_digest: Schema.String.check(Schema.isPattern(/^sha256:[0-9a-f]{64}$/)),
  image: Schema.String,
});

const databaseEndpoint = PreviewRuntimeBinding.fields.databaseEndpoint;
const databaseVersion = Schema.String.check(
  Schema.isPattern(/^[1-9][0-9]{0,9}$/)
);

const callback = Schema.Struct({
  originDigest: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
});

const bindings = Schema.Struct({
  callback,
  approval,
  rollout: plannedRollout,
  database: Schema.Struct({
    secretId: Schema.String,
    endpoint: databaseEndpoint,
    version: databaseVersion,
    neonProjectId: Schema.String,
    neonBranchId: Schema.String,
  }),
});

// The database pin the controller found serving the existing stack. It must
// match the separately supplied secret pin, not replace it.
const servingDatabase = Schema.Struct({
  version: databaseVersion,
  endpoint: databaseEndpoint,
});

const probeBindings = Schema.Struct({
  approval,
  database: bindings.fields.database,
  state: Schema.Literal("prepared"),
  deploymentOrigin: PreviewPublicOrigin,
  servingDatabase,
  rollout: Schema.Struct({
    ...plannedRollout.fields,
    action: Schema.Literal("reuse"),
    services: Schema.Tuple([]),
    queues: Schema.Tuple([]),
  }),
});

const serviceChange = <Change extends "create" | "update">(change: Change) =>
  Schema.Array(
    Schema.Struct({
      role: Schema.String,
      name: Schema.String,
      change: Schema.Literal(change),
    })
  );

const queueCreation = Schema.Array(
  Schema.Struct({
    topic: Schema.String,
    name: Schema.String,
    change: Schema.Literal("create"),
  })
);

// A protected controller's provision preparation: the action it decided,
// the approval and rollout it rechecked and the Neon writer it rediscovered.
// Only an update names the database pin its previous head still serves.
const provisionPreparation = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("prepared"),
    action: Schema.Literal("create"),
    approval,
    rollout: Schema.Struct({
      ...plannedRollout.fields,
      services: serviceChange("create"),
      queues: queueCreation,
    }),
    writerEndpoint: databaseEndpoint,
    callback,
  }),
  Schema.Struct({
    state: Schema.Literal("prepared"),
    action: Schema.Literal("update"),
    approval,
    rollout: Schema.Struct({
      ...plannedRollout.fields,
      services: serviceChange("update"),
      queues: Schema.Tuple([]),
    }),
    writerEndpoint: databaseEndpoint,
    callback,
    servingDatabase,
  }),
]);

// Every field the preparation and pin carry is accounted for.
const exactly = { onExcessProperty: "error" } as const;

export type PreviewServiceBindings = typeof bindings.Type;

/** A controller's prepared `create` or `update`, as the controller sends it. */
export type PreviewProvisionPreparation = typeof provisionPreparation.Encoded;

/** The independently verified database secret version and endpoint pin. */
export type PreviewDatabasePin = PreviewServiceBindings["database"];

export interface PreviewEnvironmentTarget {
  readonly desired: ReturnType<typeof desiredPreviewEnvironment>;
  readonly image: string;
  readonly deploymentId: string;
  readonly neonBranchId: string;
  readonly databaseVersion: string;
  readonly databaseEndpoint: string;
  readonly callbackOriginDigest: string;
}

// The approval and the rollout fields every planned action shares.
interface ApprovedRolloutBindings {
  readonly approval: typeof approval.Type;
  readonly rollout: Omit<typeof plannedRollout.Type, "action">;
}

// The approved desired environment of a rollout, checked against it.
const approvedRollout = Effect.fnUntraced(function* ({
  approval,
  rollout,
}: ApprovedRolloutBindings) {
  const desired = yield* Effect.try(() => desiredPreviewEnvironment(approval));
  const image = `${desired.resources.image_repository}@${rollout.image_digest}`;
  if (
    rollout.environment_id !== desired.environment_id ||
    rollout.head_sha !== desired.version.head_sha ||
    rollout.deployment_id !== approval.vercel_deployment_id ||
    rollout.database_branch_id !== approval.neon_branch_id ||
    rollout.image !== image
  ) {
    return yield* Effect.fail("Inconsistent bindings");
  }
  return {
    desired,
    image,
    deploymentId: approval.vercel_deployment_id,
    neonBranchId: approval.neon_branch_id,
  };
});

// Structural consistency only. A future protected caller must verify the
// approval, lease, rollout and provenance of this secret version independently.
const checkedTarget = Effect.fnUntraced(function* ({
  approval,
  rollout,
  database,
  callback,
}: ApprovedRolloutBindings &
  Pick<PreviewServiceBindings, "database" | "callback">) {
  const target = yield* approvedRollout({ approval, rollout });
  if (
    database.neonProjectId !== approval.neon_project_id ||
    database.neonBranchId !== approval.neon_branch_id ||
    database.secretId !==
      previewEnvironmentSecretId(target.desired.environment_id, "database")
  ) {
    return yield* Effect.fail("Inconsistent bindings");
  }
  return {
    ...target,
    callbackOriginDigest: callback.originDigest,
    databaseVersion: database.version,
    databaseEndpoint: database.endpoint,
  } satisfies PreviewEnvironmentTarget;
});

const servesPin = (
  serving: typeof servingDatabase.Type,
  target: PreviewEnvironmentTarget
) =>
  serving.version === target.databaseVersion &&
  serving.endpoint === target.databaseEndpoint;

// The exact change set that touches every canonical service, in the
// environment's own order, and creates every queue or none.
const canonicalChanges = (
  { resources }: PreviewEnvironmentTarget["desired"],
  change: "create" | "update"
) => ({
  services: Object.entries(resources.services).map(([role, name]) => ({
    role,
    name,
    change,
  })),
  queues:
    change === "create"
      ? Object.entries(resources.queues).map(([topic, name]) => ({
          topic,
          name,
          change,
        }))
      : [],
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

// The frontend origin and the proof the PR's API must return: only public
// identifiers, never the approval, database URL or provider credentials.
const probeBinding = (
  target: PreviewEnvironmentTarget,
  deploymentOrigin: typeof PreviewPublicOrigin.Type
) => ({
  deploymentOrigin,
  expected: {
    prNumber: Number(target.desired.resources.pr_number),
    headRef: target.desired.branch.head_ref,
    commitSha: target.desired.version.head_sha,
    deploymentId: target.deploymentId,
    neonBranchId: target.neonBranchId,
    databaseEndpoint: target.databaseEndpoint,
  },
});

// Only a freshly prepared reuse snapshot whose serving database matches the
// independently verified pin belongs here. Do not send the approval or
// provider credentials to the app.
export const previewProbeBinding = Effect.fn(
  "PreviewEnvironmentServices.probe"
)(
  function* (input: typeof probeBindings.Type) {
    const decoded = yield* Schema.decodeEffect(probeBindings)(input);
    const target = yield* checkedTarget({
      ...decoded,
      callback: {
        originDigest: previewCallbackOriginFingerprint(
          decoded.deploymentOrigin
        ),
      },
    });
    if (!servesPin(decoded.servingDatabase, target)) {
      return yield* Effect.fail("Serving database differs from its pin");
    }
    return probeBinding(target, decoded.deploymentOrigin);
  },
  Effect.mapError(() => "Invalid preview probe bindings")
);

type FirstRolloutPreparation = Extract<
  typeof provisionPreparation.Type,
  { action: "create" }
>;

// A first rollout must create every canonical service and queue.
const firstRolloutTarget = Effect.fnUntraced(function* ({
  approval,
  rollout,
}: FirstRolloutPreparation) {
  const target = yield* approvedRollout({ approval, rollout });
  const { services, queues } = canonicalChanges(target.desired, "create");
  if (
    !isDeepStrictEqual(rollout.services, services) ||
    !isDeepStrictEqual(rollout.queues, queues)
  ) {
    return yield* Effect.fail("Incomplete first rollout");
  }
  return target;
});

/**
 * The complete target a protected controller prepared for provisioning, or
 * a failure. `create` requires the whole environment to be created and no
 * database pin: the verified stage is empty. `update` requires every service
 * to be updated with no queue change, and the independent database pin to
 * match the approved target, the rediscovered writer and the pin the
 * previous head serves. Structural agreement only; it grants no authority.
 */
export const previewProvisionTarget = Effect.fn(
  "PreviewEnvironmentServices.provision"
)(
  function* (
    prepared: PreviewProvisionPreparation,
    database?: PreviewDatabasePin
  ) {
    const decoded = yield* Schema.decodeEffect(provisionPreparation)(
      prepared,
      exactly
    );
    const { approval, rollout } = decoded;
    if (decoded.action === "create") {
      if (database !== undefined) {
        return yield* Effect.fail("A first rollout has no database pin");
      }
      const target = yield* firstRolloutTarget(decoded);
      return { action: decoded.action, desired: target.desired } as const;
    }
    if (database === undefined) {
      return yield* Effect.fail("An update requires its database pin");
    }
    const input = {
      approval,
      rollout,
      callback: decoded.callback,
      database: yield* Schema.decodeEffect(bindings.fields.database)(
        database,
        exactly
      ),
    };
    const target = yield* checkedTarget(input);
    if (
      !isDeepStrictEqual(
        rollout.services,
        canonicalChanges(target.desired, "update").services
      ) ||
      decoded.writerEndpoint !== target.databaseEndpoint ||
      !servesPin(decoded.servingDatabase, target)
    ) {
      return yield* Effect.fail("Inconsistent update");
    }
    return {
      action: decoded.action,
      desired: target.desired,
      bindings: input,
    } as const;
  },
  Effect.mapError(() => "Invalid preview provision bindings")
);

// The first secret version a new environment's database receives.
export const initialDatabaseVersion = "1";

// A complete first rollout at version `1` of its database secret, pinned at
// the writer the controller rediscovered.
const initialServicesTarget = Effect.fnUntraced(function* (
  prepared: PreviewProvisionPreparation,
  database: PreviewDatabasePin
) {
  const decoded = yield* Schema.decodeEffect(provisionPreparation)(
    prepared,
    exactly
  );
  if (decoded.action !== "create") {
    return yield* Effect.fail("Not a first rollout");
  }
  yield* firstRolloutTarget(decoded);
  // Only the declaration needs the verified create lists. The protected
  // record uses the same canonical rollout on creation and on later reads.
  const { services: _services, queues: _queues, ...rollout } = decoded.rollout;
  const input = {
    approval: decoded.approval,
    rollout,
    callback: decoded.callback,
    database: yield* Schema.decodeEffect(bindings.fields.database)(
      database,
      exactly
    ),
  };
  const target = yield* checkedTarget(input);
  if (
    target.databaseVersion !== initialDatabaseVersion ||
    decoded.writerEndpoint !== target.databaseEndpoint
  ) {
    return yield* Effect.fail("Not the initial database pin");
  }
  return { target, bindings: input } as const;
});

/**
 * The service bindings of a controller's prepared first rollout combined
 * with the independently supplied pin of its first database secret version,
 * or a failure. Only a complete `create` preparation qualifies, and the pin
 * must be exactly version `1` of the PR's database secret at the
 * rediscovered writer for the approved Neon project and branch. Structural
 * agreement only; it grants no authority.
 */
export const previewInitialServicesTarget = Effect.fn(
  "PreviewEnvironmentServices.initialServices"
)(
  function* (
    prepared: PreviewProvisionPreparation,
    database: PreviewDatabasePin
  ) {
    const { target, bindings } = yield* initialServicesTarget(
      prepared,
      database
    );
    return { desired: target.desired, bindings } as const;
  },
  Effect.mapError(() => "Invalid initial preview service bindings")
);

/**
 * The probe binding of a controller's prepared first rollout: the same
 * checks as {@link previewInitialServicesTarget}, with the separately
 * verified public origin of the PR's approved frontend deployment. Never a
 * reuse binding; it carries no serving database. Structural agreement only;
 * the caller owns the origin's provenance and every recheck around the probe.
 */
export const previewInitialProbeBinding = Effect.fn(
  "PreviewEnvironmentServices.initialProbe"
)(
  function* (
    prepared: PreviewProvisionPreparation,
    database: PreviewDatabasePin,
    deploymentOrigin: string
  ) {
    const { target } = yield* initialServicesTarget(prepared, database);
    const origin =
      yield* Schema.decodeUnknownEffect(PreviewPublicOrigin)(deploymentOrigin);
    if (
      target.callbackOriginDigest !== previewCallbackOriginFingerprint(origin)
    ) {
      return yield* Effect.fail(
        "Preview callback origin differs from the deployment"
      );
    }
    return probeBinding(target, origin);
  },
  Effect.mapError(() => "Invalid initial preview probe bindings")
);

// An updated, fully observed target has an independent history of its
// service generations. Its controller proves that history, the current
// database pin and the origin on both sides of this exchange.
export const previewUpdatedProbeBinding = Effect.fn(
  "PreviewEnvironmentServices.updatedProbe"
)(
  function* (input: PreviewServiceBindings, deploymentOrigin: string) {
    const target = yield* checkedTarget(
      yield* Schema.decodeEffect(bindings)(input)
    );
    if (target.databaseVersion !== initialDatabaseVersion)
      return yield* Effect.fail("Unexpected updated database version");
    const origin =
      yield* Schema.decodeUnknownEffect(PreviewPublicOrigin)(deploymentOrigin);
    if (
      target.callbackOriginDigest !== previewCallbackOriginFingerprint(origin)
    ) {
      return yield* Effect.fail(
        "Preview callback origin differs from the deployment"
      );
    }
    return probeBinding(target, origin);
  },
  Effect.mapError(() => "Invalid updated preview probe bindings")
);
