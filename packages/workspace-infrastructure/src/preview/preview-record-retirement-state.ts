// Retire one step of the oldest deployment record in a PR's record stack,
// `${previewRecordStack}/${environmentId}/`, with the same row policy as
// the grant retirement stores in `preview-grant-retirement-state.ts`.
//
// `previewRecordRemoval` derives the step from the whole record stack
// before it: the stage holds exactly the rows of that plan, each `created`
// at its verified generation, and nothing else besides the deploy lease.
// The step retires only rows of the oldest record:
//
// - `frontend`: the only record's frontend grant. Its secret and both
//   runtime readers drop their edge to it.
// - `services`: the oldest record's API and worker readers. Its secret
//   drops its edges to them.
// - `container`: the oldest record's secret, which grants nothing.
//
// Each retained row of the oldest record is written once at its receipt
// generation without exactly the retired edges. Then each retired row, a
// `created` leaf with no bindings, no interrupted marker and the `destroy`
// removal policy, is written once as `deleting` and deleted at that
// generation only after `confirmRemoval()`, under this store's unexpired
// lease and a fresh listing at every expected generation. A newer record's
// rows never gain or lose an edge and stay at their receipt generations.

import { isDeepStrictEqual } from "node:util";
import {
  previewRecordRemoval,
  previewRecordStack,
} from "@deskohub/workspace-cloud-run/preview-environment";
import * as Effect from "effect/Effect";
import type { PreviewDeploymentRecord } from "./preview-deployment-secret";
import {
  createdRows,
  onlyOptions,
  type Retirement,
  type RetirementState,
  refuseScope,
  retirementState,
  stageOptionKeys,
} from "./preview-grant-retirement-state";
import type { StageAccess } from "./preview-stage-objects";

/** One step of the oldest record, as `previewRecordRemoval` takes it. */
export type PreviewRecordRemovalStep = "frontend" | "services" | "container";

export interface PreviewRecordRetirementStateOptions extends StageAccess {
  /**
   * Every row of the record stack before this step, each at the verified
   * generation from the controller: exactly the logical IDs of
   * `previewRecordPlan(prNumber, deployments)`.
   */
  readonly generations: Readonly<Record<string, string>>;
  /** The whole record stack before this step, oldest first. */
  readonly deployments: ReadonlyArray<PreviewDeploymentRecord>;
  readonly remove: PreviewRecordRemovalStep;
}

const optionKeys = new Set<PropertyKey>([
  ...stageOptionKeys,
  "deployments",
  "remove",
]);

/**
 * The retirement of one record step, or nothing when the step is invalid
 * or would change a row beyond dropping the retired edges.
 */
const recordRetirementOf = (
  prNumber: number,
  deployments: ReadonlyArray<PreviewDeploymentRecord>,
  remove: PreviewRecordRemovalStep
): Retirement | undefined => {
  let removal: ReturnType<typeof previewRecordRemoval>;
  try {
    removal = previewRecordRemoval(prNumber, deployments, remove);
  } catch {
    return;
  }
  const { before, after, retired } = removal;
  const retiring = new Set(retired);
  const surviving = new Map(
    after.records.flatMap(({ dependents }) => Object.entries(dependents))
  );
  const removals = new Map<string, ReadonlySet<string>>();
  for (const { dependents } of before.records) {
    for (const [logicalId, edges] of Object.entries(dependents)) {
      if (retiring.has(logicalId)) {
        // A retired row is a leaf.
        if (edges.length > 0) return;
        continue;
      }
      const kept = edges.filter((edge) => !retiring.has(edge));
      // A surviving row keeps every other edge, in order, and gains none.
      if (!isDeepStrictEqual(surviving.get(logicalId), kept)) return;
      if (kept.length < edges.length) {
        removals.set(
          logicalId,
          new Set(edges.filter((edge) => retiring.has(edge)))
        );
      }
    }
  }
  if (surviving.size + retiring.size !== before.logicalIds.length) return;
  return {
    stack: previewRecordStack,
    logicalIds: before.logicalIds,
    retired: retiring,
    removals,
    leaves: true,
    destroys: true,
  };
};

/**
 * Alchemy's bucket state for one retirement step of the oldest record in a
 * PR's record stack, `${previewRecordStack}/${environmentId}/`. The
 * deployments before the step and `remove` determine every row through
 * `previewRecordRemoval`; each reads `created`. Only the oldest record's
 * rows change: each retained row once, without exactly the retired edges,
 * then each retired leaf once as `deleting`, deleted at that generation
 * only after `confirmRemoval()`. A newer record's rows stay at their
 * receipt generations. Fails with a fixed `StateStoreError` before any
 * request for an invalid PR number, a token that is not a redacted bearer
 * token, a missing transport, deployments or a step `previewRecordRemoval`
 * refuses, any other option, or generations that are not exactly the
 * stack's logical IDs at canonical generations. The lease is bound to the
 * ambient scope.
 */
export const makePreviewRecordRetirementState = (
  options: PreviewRecordRetirementStateOptions
): RetirementState =>
  Effect.suspend(() => {
    if (!onlyOptions(options, optionKeys)) return refuseScope();
    return retirementState(
      "gcs-preview-record-retirement",
      options,
      options.generations,
      recordRetirementOf(options.prNumber, options.deployments, options.remove),
      createdRows
    );
  });
