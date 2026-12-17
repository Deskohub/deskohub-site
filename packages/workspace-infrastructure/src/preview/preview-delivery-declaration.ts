import { isDeepStrictEqual } from "node:util";
// What remains of one closed, drained PR's preview delivery after each
// retirement step, as an Alchemy declaration for the per-PR stack. Only
// offline tests apply it.
//
// The stack after the last queue is deleted is registered in a separate
// in-memory stack with the same identity. Only the rows that survive the
// requested step are then copied, unchanged, into the caller's empty stack.
// The earlier declarations therefore stay the single source of every prop,
// FQN and dependency.

import {
  type PreviewDeliveryStep,
  previewDeliveryStep,
  previewDeliverySteps,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { adopt } from "alchemy/AdoptPolicy";
import * as Output from "alchemy/Output";
import type * as Plan from "alchemy/Plan";
import { Stack, type StackSpec } from "alchemy/Stack";
import * as Effect from "effect/Effect";
import { declareAfterPreviewDrain } from "./preview-environment-services";
import {
  initialDatabaseVersion,
  type PreviewServiceBindings,
  previewEnvironmentTarget,
} from "./preview-environment-target";
import { interruptedMarkers } from "./preview-grant-retirement-state";
import type { RetirementRows } from "./preview-retirement-rows";
import {
  initialRetirementRows,
  updatedRetirementRows,
} from "./preview-retirement-rows";
import { drainingResources } from "./preview-service-deploy";

const drainedRows = previewDeliverySteps.flatMap(({ rows }) => rows);

/** The rows left after `step`, in step order. */
const survivorsAfter = (step: PreviewDeliveryStep) =>
  previewDeliverySteps
    .slice(previewDeliverySteps.indexOf(step) + 1)
    .flatMap(({ rows }) => rows);

// Apply first commits downstream changes on each parent and only then
// marks the leaves. Catch a bad leaf before it can change any parent.
const settledLeaf = (
  item: Plan.Delete | undefined,
  status: "updated" | "created"
) =>
  item?.action === "delete" &&
  item.state.status === status &&
  !Object.hasOwn(item.state, "old") &&
  item.state.removalPolicy === "destroy" &&
  interruptedMarkers.every((marker) => !Object.hasOwn(item.state, marker)) &&
  item.downstream.length === 0 &&
  item.bindings.length === 0;

const plannedStep = (
  plan: Plan.Plan<undefined>,
  stack: StackSpec<undefined>,
  step: PreviewDeliveryStep,
  rows: RetirementRows
) => {
  const keep = new Set(survivorsAfter(step).map((row) => row.logicalId));
  const types = Object.fromEntries(
    Object.entries(drainingResources).filter(([id]) => keep.has(id))
  );
  return (
    Object.keys(types).length === keep.size &&
    rows.retained(plan, stack, types, step.rows.length) &&
    step.rows.every(({ logicalId }) =>
      settledLeaf(
        plan.deletions[logicalId],
        step.kind === "service" ? rows.serviceStatus : "created"
      )
    )
  );
};

export const onlyDeliveryStep = (
  plan: Plan.Plan<undefined>,
  stack: StackSpec<undefined>,
  step: PreviewDeliveryStep
) => plannedStep(plan, stack, step, initialRetirementRows);
export const onlyUpdatedDeliveryStep: typeof onlyDeliveryStep = (
  plan,
  stack,
  step
) => plannedStep(plan, stack, step, updatedRetirementRows);

type Draft = Pick<StackSpec, "resources" | "bindings" | "actions">;

const isEmptyRecord = (value: Draft[keyof Draft]) =>
  Reflect.ownKeys(value).length === 0;

// previewStack is a StackSpec<undefined>. Tests and inner registration
// contexts also use the Stack service shape, which omits output entirely.
const noOutput = (stack: Omit<StackSpec, "output">) => {
  const descriptor = Object.getOwnPropertyDescriptor(stack, "output");
  return (
    descriptor === undefined ||
    (Object.hasOwn(descriptor, "value") && descriptor.value === undefined)
  );
};

/** A stack nothing has been registered on yet. */
const isEmptyStack = (stack: Omit<StackSpec, "output">) =>
  noOutput(stack) &&
  isEmptyRecord(stack.resources) &&
  isEmptyRecord(stack.bindings) &&
  isEmptyRecord(stack.actions);

const sameMembers = (
  left: ReadonlyArray<string>,
  right: ReadonlyArray<string>
) =>
  left.length === right.length &&
  isDeepStrictEqual(left.toSorted(), right.toSorted());

/** Each registered row and its direct upstreams, as the plan derives them. */
const declaredParents = (draft: Draft, logicalId: string) => {
  const resource = draft.resources[logicalId];
  if (resource?.FQN !== logicalId || resource.LogicalId !== logicalId) return;
  return Object.keys({
    ...Output.upstreamAny(resource.Props),
    ...Output.upstreamAny(draft.bindings[logicalId] ?? []),
  });
};

/** The drained stack registered exactly the canonical rows and edges. */
const isCanonicalDraft = (draft: Draft) =>
  isEmptyRecord(draft.actions) &&
  sameMembers(
    Object.keys(draft.resources),
    drainedRows.map(({ logicalId }) => logicalId)
  ) &&
  Object.keys(draft.bindings).every((id) =>
    Object.hasOwn(draft.resources, id)
  ) &&
  drainedRows.every(({ logicalId, parents }) => {
    const declared = declaredParents(draft, logicalId);
    return declared !== undefined && sameMembers(declared, parents);
  });

/**
 * Registers exactly the rows of one PR's drained preview that survive the
 * delivery step `stepId`, under their unchanged FQNs and props, into the
 * PR's own empty stack. Every row retires after all
 * its dependents, so each surviving row keeps all of its upstreams. An unknown step, inconsistent bindings,
 * a database secret version other than `1` or a stack that already holds
 * anything refuses before the stack changes. Nothing is ever adopted.
 */
export const declareAfterPreviewDeliveryStep = Effect.fn(
  "PreviewDelivery.declareAfterStep"
)(function* (bindings: PreviewServiceBindings, stepId: string) {
  const step = previewDeliveryStep(stepId);
  if (step === undefined) {
    return yield* Effect.die(new Error("Unknown preview delivery step"));
  }
  // Check and register one copy, so a getter cannot change what was checked.
  const pinned = yield* Effect.try(() => structuredClone(bindings)).pipe(
    Effect.orDie
  );
  const target = yield* previewEnvironmentTarget(pinned);
  if (target.databaseVersion !== initialDatabaseVersion) {
    return yield* Effect.die(new Error("Unexpected preview database version"));
  }
  const stack = yield* Stack;
  if (!isEmptyStack(stack)) {
    return yield* Effect.die(new Error("Preview delivery stack is not empty"));
  }
  const draft: Draft = { resources: {}, bindings: {}, actions: {} };
  yield* declareAfterPreviewDrain(pinned, []).pipe(
    Effect.provideService(Stack, {
      name: stack.name,
      stage: stack.stage,
      ...draft,
    })
  );
  if (!isCanonicalDraft(draft)) {
    return yield* Effect.die(new Error("Unexpected drained preview stack"));
  }
  yield* Effect.suspend(() => {
    if (!isEmptyStack(stack)) {
      return Effect.die(new Error("Preview delivery stack is not empty"));
    }
    for (const { logicalId } of survivorsAfter(step)) {
      const row = draft.resources[logicalId];
      if (row) stack.resources[logicalId] = row;
      const rowBindings = draft.bindings[logicalId];
      if (rowBindings) stack.bindings[logicalId] = rowBindings;
    }
    return Effect.void;
  });
}, adopt(false));
