import { previewRolloutOrder } from "@deskohub/workspace-cloud-run/preview-environment";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  initialDatabaseVersion,
  type PreviewEnvironmentTarget,
  type PreviewServiceBindings,
  previewEnvironmentTarget,
} from "./preview-environment-target";

/** The last service a step of a head change has moved to the next head. */
export type PreviewServiceChangeStep = (typeof previewRolloutOrder)[number];

/**
 * One step of moving a closed, draining PR's services from its previous head
 * to its next head. Services move in a fixed order: the tasks worker, the
 * scheduler worker, then the API.
 */
export interface PreviewServiceChange {
  readonly previous: PreviewServiceBindings;
  readonly next: PreviewServiceBindings;
  readonly through: PreviewServiceChangeStep;
}

// The request's own fields, and nothing else: no selector, map or role list.
const changeRequest = Schema.Struct({
  previous: Schema.Unknown,
  next: Schema.Unknown,
  through: Schema.Literals(previewRolloutOrder),
});

// Every bound field, and whether a head change may change it. Only the head,
// its deployment, its build and its image follow the head; the PR, its head
// ref, its Neon branch and its database pin stay exactly the same.
const changeable = {
  callback: { originDigest: true },
  approval: {
    repository_id: false,
    pr_number: false,
    head_sha: true,
    head_ref: false,
    vercel_deployment_id: true,
    neon_project_id: false,
    neon_branch_id: false,
  },
  rollout: {
    state: false,
    action: false,
    environment_id: false,
    head_sha: true,
    build_generation: true,
    deployment_id: true,
    database_branch_id: false,
    image_digest: true,
    image: true,
  },
  database: {
    secretId: false,
    endpoint: false,
    version: false,
    neonProjectId: false,
    neonBranchId: false,
  },
} as const satisfies {
  readonly [Part in keyof PreviewServiceBindings]: {
    readonly [Field in keyof PreviewServiceBindings[Part]]-?: boolean;
  };
};

// Shared by the declaration and the provider contract.
export const changesOnlyItsHead = (
  previous: PreviewServiceBindings,
  next: PreviewServiceBindings
) =>
  Object.entries(changeable).every(([part, fields]) =>
    Object.entries(fields).every(
      ([field, mayChange]) =>
        mayChange ||
        Reflect.get(Reflect.get(previous, part), field) ===
          Reflect.get(Reflect.get(next, part), field)
    )
  );

const distinctHeads = (
  previous: PreviewEnvironmentTarget,
  next: PreviewEnvironmentTarget
) =>
  previous.desired.version.head_sha !== next.desired.version.head_sha &&
  previous.desired.version.revision_tag !== next.desired.version.revision_tag &&
  previous.deploymentId !== next.deploymentId &&
  previous.callbackOriginDigest !== next.callbackOriginDigest;

/**
 * The checked targets of one head-change step, and the services it has moved
 * to the next head, or a defect. The request is copied once, and only the
 * copy is read. Both heads must be valid bindings of the same PR at its
 * initial database version, with the same head ref, Neon branch and pin, and
 * a different head commit, revision tag and deployment. Structural agreement
 * only; it grants no authority.
 */
export const previewServiceChangeTargets = Effect.fn(
  "PreviewEnvironmentServices.change"
)(
  function* (change: PreviewServiceChange) {
    const snapshot = yield* Effect.try(() => structuredClone(change));
    const { through } = yield* Schema.decodeEffect(changeRequest)(snapshot, {
      onExcessProperty: "error",
    });
    const { previous, next } = snapshot;
    const moved = previewRolloutOrder.slice(
      0,
      previewRolloutOrder.indexOf(through) + 1
    );
    const previousTarget = yield* previewEnvironmentTarget(previous);
    const nextTarget = yield* previewEnvironmentTarget(next);
    if (
      previous.database.version !== initialDatabaseVersion ||
      !changesOnlyItsHead(previous, next) ||
      !distinctHeads(previousTarget, nextTarget)
    ) {
      return yield* Effect.fail("Invalid preview service change");
    }
    return { previous: previousTarget, next: nextTarget, moved } as const;
  },
  Effect.mapError(() => "Invalid preview service change"),
  Effect.orDie
);
