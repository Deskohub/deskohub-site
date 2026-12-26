import {
  interruptedMarkers,
  settledAfterUpdate,
  statusAfterUpdate,
} from "./preview-settled-rows";
// Retire one PR's frontend grant, its API invocation grant or the direct
// publishers of its first remaining topic, in that order. Each apply drops
// the grants for just one policy. Once no topic publishes, the same store
// removes the first remaining queue, one queue per apply.
//
// The stage lives in the shared preview state bucket at
// `${previewEnvironmentState.stack}/${environmentId}/` and may hold only the
// receipt's rows and the stage's deploy lease. The receipt names exactly the
// foundation, remaining services and permissions for its phase, each
// `created` at its generation. The shared stage adapter in
// `preview-stage-objects.ts` confines every request. This store
// allows only the row changes Alchemy's Apply makes to drop the grants:
//
// 1. Noop commits remove only the retired grants from each declared
//    parent's `downstream`. Allow one write per parent at the verified
//    generation, preserving every other field and edge.
// 2. Its garbage collection then writes each retired grant row once, at its
//    receipt generation, as `deleting`, otherwise identical, before the
//    provider delete.
// 3. Only after `confirmRemoval()` may it delete those rows, each only at
//    the `deleting` generation this store wrote.
//
// Queue removal has no step 1: its stage holds the foundation's
// non-queue rows, the closed services and the remaining queues. The first
// remaining queue is its only retired row; its receipt row must have no
// dependents, no bindings and no marker of an interrupted change.
//
// Delivery retirement retires one step of `previewDeliverySteps` once the
// last queue is gone. Its stage holds exactly the rows of that step and of
// every later step. As for grants, the noop commits first drop only the
// step's declared edges from their parents; garbage collection then marks
// each of the step's rows, which must each be a `created` leaf with no
// bindings, no interrupted marker and the `destroy` removal policy.
//
// Registry retirement uses the same row policy on the separate registry
// stack's PR stage, `${previewRegistryStack}/${environmentId}/`. Its only
// row is the image repository's, retired as a leaf without parents, so
// nothing survives it.
//
// Record retirement (`preview-record-retirement-state.ts`) uses the same
// row policy on the record stack's PR stage, one step of its oldest record
// per apply.
//
// The `makeUpdated*` factories retire the same stages after a completed
// service update: each service row of `previewServiceLogicalIds` in the
// stage, surviving or retiring, must read as a Cloud Run service `updated`
// with no `old` value, no interrupted marker and the `destroy` removal
// policy; every other row must still read `created`. A retained service
// keeps `updated` while it drops its edges, and a retired one is marked
// `deleting` from `updated`. Every other check is the same.
//
// Every other row stays at its receipt generation. Stack outputs, other
// keys, the parent folder, the bucket, its IAM policy and other stacks are
// never touched, and no stage is ever deleted. Any listing that shows a row
// this store does not account for, any read of an unexpected value, and any
// row write or delete outside these steps, or that overlaps another of the
// same row, conflicts, fails, is refused or ends without a clear answer,
// closes every row write, delete and confirmation for the store's lifetime.
// Nothing is retried or resumed here. Errors carry fixed messages only.

import { isDeepStrictEqual } from "node:util";
import {
  previewAccountLogicalIds,
  previewAdmissionGrants,
  previewClosedServiceLogicalIds,
  previewDeliveryStep,
  previewDeliverySteps,
  previewEnvironmentState,
  previewFoundationLogicalIds,
  previewPublishingGrants,
  previewPublishingLogicalIds,
  previewQueueLogicalIds,
  previewQueueTopics,
  previewRegistryLogicalId,
  previewRegistryStack,
} from "@deskohub/workspace-cloud-run/preview-environment";
import {
  type BucketObjects,
  makeBucketState,
  type WriteCondition,
} from "alchemy/State/BucketState";
import { type StateService, StateStoreError } from "alchemy/State/State";
import * as Clock from "effect/Clock";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import {
  type PreviewQueueTopic,
  publishingTopics,
  remainingQueueTopics,
} from "./preview-environment-queues";
import {
  byteLength,
  decodeEdges,
  decodeLease,
  decodeRowObject,
  isStageAccess,
  makeStageObjects,
  maxRowBytes,
  type RowObject,
  receiptGenerations,
  rowDecoder,
  type StageAccess,
  type StageFailure,
  type StageKeys,
  stageKeys,
} from "./preview-stage-objects";

export type PreviewRetirementAction =
  | keyof typeof previewAdmissionGrants
  | "queue";

export interface PreviewGrantRetirementStateOptions extends StageAccess {
  /**
   * The exact set of surviving logical IDs before this change, each
   * at the verified generation from the controller.
   */
  readonly generations: Readonly<Record<string, string>>;
  /**
   * Every topic that publishes now, in `previewQueueTopics` order. The
   * first one stops publishing only during queue retirement.
   */
  readonly publishing: ReadonlyArray<PreviewQueueTopic>;
  readonly action: PreviewRetirementAction;
}

export interface PreviewQueueRemovalStateOptions extends StageAccess {
  /**
   * The exact set of surviving logical IDs before this change, each
   * at the verified generation from the controller.
   */
  readonly generations: Readonly<Record<string, string>>;
  /**
   * The queues that still exist, a nonempty suffix of
   * `previewQueueTopics`. The first one is removed.
   */
  readonly remaining: ReadonlyArray<PreviewQueueTopic>;
}

export interface PreviewDeliveryRetirementStateOptions extends StageAccess {
  /**
   * The exact set of surviving logical IDs before this change, each
   * at the verified generation from the controller: the rows of the step
   * and of every later step.
   */
  readonly generations: Readonly<Record<string, string>>;
  /** The `id` of one step in `previewDeliverySteps`, the one that retires. */
  readonly stepId: string;
}

export interface PreviewGrantRetirementChecks {
  /**
   * Whether every retained row already dropped its retired edges, every
   * retired grant row stands `deleting` at the generation this store wrote,
   * every other row was read at its receipt generation, no row write or
   * delete is in flight, and a fresh listing shows exactly those
   * generations and this store's live lease.
   */
  readonly ownsRemoval: () => Effect.Effect<boolean, StateStoreError>;
  /**
   * Checks the same as `ownsRemoval()` and, when it holds, lets the store
   * delete each retired grant row, only at its `deleting` generation.
   * Call it only once the grants' removal from the live policy is
   * confirmed.
   */
  readonly confirmRemoval: () => Effect.Effect<boolean, StateStoreError>;
  /**
   * Each surviving row's generation, once every retired grant row was
   * deleted after `confirmRemoval()`, every retained row was written once
   * and every other row was read at its receipt generation, with nothing
   * failed.
   */
  readonly confirmed: () => Readonly<Record<string, string>> | undefined;
}

const failureMessages = {
  scope:
    "The preview grant retirement state store refused an operation outside its PR's environment stage",
  unreadable: "The preview grant retirement state could not be read",
  foreign:
    "The preview environment stage holds an object the grant retirement does not own",
  malformed: "The preview grant retirement state holds an unexpected object",
  changing: "The preview grant retirement state changed outside this deploy",
  unwritable: "The preview grant retirement state could not be written",
  conflict: "A preview grant retirement row changed outside this deploy",
  closed:
    "Preview grant retirement row changes are closed after a conflicting or uncertain change",
  undeletable: "The preview grant retirement state could not delete an object",
} as const satisfies Record<StageFailure, string>;

/** The fixed message of each failure the store's own errors can carry. */
export const previewGrantRetirementStateFailures: Readonly<
  Record<StageFailure, string>
> = failureMessages;

const userAgent = "Deskohub-Workspace-Preview-Grant-Retirement-State";

const closedResources = [
  ...previewFoundationLogicalIds,
  ...previewClosedServiceLogicalIds,
];

/** The rows one retirement store accounts for and how each may change. */
export interface Retirement {
  /** The stack whose PR stage holds the rows; the environment stack by default. */
  readonly stack?: string;
  readonly logicalIds: ReadonlyArray<string>;
  readonly retired: ReadonlySet<string>;
  readonly removals: ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * Whether each retired row must have no dependents, no bindings and no
   * interrupted marker.
   */
  readonly leaves: boolean;
  /** Whether each retired row must carry the `destroy` removal policy. */
  readonly destroys?: boolean;
}

const admissionRetirement = (action: keyof typeof previewAdmissionGrants) => {
  const grant = previewAdmissionGrants[action];
  const retired = new Set([grant.logicalId]);
  const removals = new Map(grant.parents.map((id) => [id, retired]));
  const logicalIds = [
    ...closedResources,
    ...previewPublishingLogicalIds,
    previewAdmissionGrants.api.logicalId,
  ];
  if (action === "frontend")
    logicalIds.push(previewAdmissionGrants.frontend.logicalId);
  return { logicalIds, retired, removals, leaves: false };
};

// Use the very same topic selection and grant IDs as the declaration.
const retirementOf = (
  publishing: ReadonlyArray<PreviewQueueTopic>,
  action: PreviewRetirementAction
): Retirement | undefined => {
  const topics = publishingTopics({ publishing });
  if (Option.isNone(topics)) return;
  if (action === "frontend" || action === "api") {
    return topics.value.size === previewQueueTopics.length
      ? admissionRetirement(action)
      : undefined;
  }
  if (action !== "queue") return;
  const [retiring] = topics.value;
  if (retiring === undefined) return;
  const grants = previewPublishingGrants.filter(({ topic }) =>
    topics.value.has(topic)
  );
  const retired = new Set<string>();
  const removals = new Map<string, Set<string>>([
    [previewQueueLogicalIds[retiring], retired],
  ]);
  for (const { topic, account, logicalId } of grants) {
    if (topic !== retiring) continue;
    retired.add(logicalId);
    removals.set(previewAccountLogicalIds[account], new Set([logicalId]));
  }
  return {
    logicalIds: [
      ...closedResources,
      ...grants.map(({ logicalId }) => logicalId),
    ],
    retired,
    removals,
    leaves: false,
  };
};

const queueIds = new Set(Object.values(previewQueueLogicalIds));
const unqueuedResources = closedResources.filter((id) => !queueIds.has(id));

/** The delivery stack keeps its workers and secret until all queues are gone. */
export const postDrainLogicalIds = (
  queues: ReadonlyArray<PreviewQueueTopic>
) => [
  ...unqueuedResources,
  ...queues.map((topic) => previewQueueLogicalIds[topic]),
];

// The same topic decoding as the declaration; only a suffix remains.
const queueRemovalOf = (
  remaining: ReadonlyArray<PreviewQueueTopic>
): Retirement | undefined => {
  const topics = remainingQueueTopics(remaining);
  if (Option.isNone(topics)) return;
  const queues = topics.value;
  const [removing] = queues;
  if (removing === undefined) return;
  return {
    logicalIds: postDrainLogicalIds(queues),
    retired: new Set([previewQueueLogicalIds[removing]]),
    removals: new Map(),
    leaves: true,
  };
};

/** The rows of `step` and of every later step, in that order. */
const deliveryLogicalIds = (index: number) =>
  previewDeliverySteps
    .slice(index)
    .flatMap(({ rows }) => rows.map(({ logicalId }) => logicalId));

const deliveryEdges = (
  step: (typeof previewDeliverySteps)[number],
  surviving: ReadonlySet<string>
) => {
  const removals = new Map<string, Set<string>>();
  for (const { logicalId, parents } of step.rows) {
    for (const parent of parents) {
      if (!surviving.has(parent)) return;
      const edges = removals.get(parent) ?? new Set<string>();
      if (edges.has(logicalId)) return;
      edges.add(logicalId);
      removals.set(parent, edges);
    }
  }
  return removals;
};

// Only a canonical step: its rows retire, and only their declared edges
// leave their parents, which all survive in a later step.
const deliveryRetirementOf = (stepId: string): Retirement | undefined => {
  const step = previewDeliveryStep(stepId);
  const index = step === undefined ? -1 : previewDeliverySteps.indexOf(step);
  if (step === undefined || index < 0 || step.rows.length === 0) return;
  const logicalIds = deliveryLogicalIds(index);
  const surviving = new Set(deliveryLogicalIds(index + 1));
  const retired = new Set(step.rows.map(({ logicalId }) => logicalId));
  const removals = deliveryEdges(step, surviving);
  if (!removals) return;
  return { logicalIds, retired, removals, leaves: true, destroys: true };
};

/**
 * The registry stage holds only the image repository's row: a `created`
 * leaf with no parents, the `destroy` removal policy and no survivors.
 */
const registryRetirement: Retirement = {
  stack: previewRegistryStack,
  logicalIds: [previewRegistryLogicalId],
  retired: new Set([previewRegistryLogicalId]),
  removals: new Map(),
  leaves: true,
  destroys: true,
};

/**
 * Whether `next` drops exactly `removals` from `previous`'s dependents,
 * in any order, and keeps every other dependent and field.
 */
const dropsDownstream = (
  previous: RowObject,
  next: RowObject,
  removals: ReadonlySet<string>
) => {
  const { downstream: before, ...rest } = previous;
  const { downstream: after, ...nextRest } = next;
  const old = decodeEdges(before);
  const edges = decodeEdges(after);
  if (
    Option.isNone(old) ||
    Option.isNone(edges) ||
    !isDeepStrictEqual(rest, nextRest)
  ) {
    return false;
  }
  const kept = new Set(old.value);
  const remaining = new Set(edges.value);
  return (
    kept.size === old.value.length &&
    remaining.size === edges.value.length &&
    [...removals].every((edge) => kept.has(edge) && !remaining.has(edge)) &&
    old.value.every((edge) => removals.has(edge) || remaining.has(edge)) &&
    edges.value.every((edge) => kept.has(edge))
  );
};

export { interruptedMarkers } from "./preview-settled-rows";

/** What each receipt row must read as, fixed by the factory. */
export interface ReceiptRows {
  /** The status `logicalId`'s row holds at its receipt generation. */
  readonly status: (logicalId: string) => string;
  /** Whether `value`, read at its receipt generation, may stand. */
  readonly stands: (logicalId: string, value: RowObject) => boolean;
}

/** Before any service update: every row `created`. */
export const createdRows: ReceiptRows = {
  status: () => "created",
  stands: () => true,
};

/**
 * After a completed update of all three services: each service row a
 * standing, `updated` Cloud Run service and every other row `created`.
 */
const updatedServiceRows: ReceiptRows = {
  status: statusAfterUpdate,
  stands: settledAfterUpdate,
};

/** Whether a row has no dependents, no bindings and no interrupted marker. */
const isLeaf = (row: RowObject) =>
  Array.isArray(row.downstream) &&
  row.downstream.length === 0 &&
  Array.isArray(row.bindings) &&
  row.bindings.length === 0 &&
  interruptedMarkers.every((marker) => !Object.hasOwn(row, marker));

/** Whether `next` is `previous`, at `status`, written as `deleting`. */
const marksDeleting = (
  previous: RowObject,
  next: RowObject,
  status: string
) => {
  const { status: before, ...rest } = previous;
  const { status: after, ...nextRest } = next;
  return (
    before === status &&
    after === "deleting" &&
    isDeepStrictEqual(rest, nextRest)
  );
};

type Role =
  | { readonly kind: "stable" }
  | { readonly kind: "retained"; readonly removals: ReadonlySet<string> }
  | { readonly kind: "retired" };

const roleOf = (
  retired: boolean,
  removals: ReadonlySet<string> | undefined
): Role => {
  if (retired) return { kind: "retired" };
  if (removals) return { kind: "retained", removals };
  return { kind: "stable" };
};

/**
 * `receipt` until this store's only write lands: `committed` for a
 * retained row, `deleting` for a retired grant row, which only its delete
 * moves on to `deleted`.
 */
type Phase = "receipt" | "committed" | "deleting" | "deleted";

/** Where each role stands once the grants left the live policy. */
const removedPhase = {
  stable: "receipt",
  retained: "committed",
  retired: "deleting",
} as const satisfies Record<Role["kind"], Phase>;

/** Where each role stands once the store deleted the retired rows. */
const confirmedPhase = {
  stable: "receipt",
  retained: "committed",
  retired: "deleted",
} as const satisfies Record<Role["kind"], Phase>;

/** A row delete refused at `ifGenerationMatch` moved, one not found vanished. */
const deleteFailures: Readonly<Record<number, StageFailure>> = {
  412: "conflict",
  404: "changing",
};

interface Row {
  readonly logicalId: string;
  readonly role: Role;
  readonly receipt: string;
  /** The status the row holds at its receipt generation. */
  readonly status: string;
  /** The row as read at its receipt generation. */
  baseline: RowObject | undefined;
  /** The value of this store's own write. */
  written: RowObject | undefined;
  /** Where the row stands; undefined once this store deleted it. */
  generation: string | undefined;
  phase: Phase;
  /** A write or delete of the row is in flight. */
  busy: boolean;
}

const objectBackend = (
  scope: StageKeys,
  { accessToken, request }: Omit<StageAccess, "prNumber">,
  receipt: ReadonlyMap<string, string>,
  { retired, removals, leaves, destroys = false }: Retirement,
  receiptRows: ReceiptRows
) => {
  const stage = makeStageObjects({
    failures: failureMessages,
    userAgent,
    keys: scope,
    accessToken,
    request,
  });
  const { failure, leaseAccess } = stage;

  const rows = new Map<string, Row>(
    [...scope.rowKeys].map(([logicalId, key]): [string, Row] => {
      const generation = receipt.get(logicalId) ?? "";
      const dropped = removals.get(logicalId);
      return [
        key,
        {
          logicalId,
          role: roleOf(retired.has(logicalId), dropped),
          receipt: generation,
          status: receiptRows.status(logicalId),
          baseline: undefined,
          written: undefined,
          generation,
          phase: "receipt",
          busy: false,
        },
      ];
    })
  );
  const decoders = new Map(
    [...rows].map(([key, row]) => [key, rowDecoder(row.logicalId)])
  );

  // Any doubt about any row closes every row change and confirmation.
  let closed = false;
  // Set once the live policy no longer holds the retired grants.
  let released = false;

  const close = (reason: StageFailure) => {
    closed = true;
    return Effect.fail(failure(reason));
  };

  // Listings can race a row change, including one that completes between
  // dispatch and receipt. No in-flight allowance extends to the removal
  // checks: their listing runs only after every row change has finished.
  const accountedFor = (
    before: ReadonlyMap<
      string,
      { generation: string | undefined; busy: boolean }
    >,
    objects: ReadonlyMap<string, string>
  ) => {
    for (const [key, row] of rows) {
      const earlier = before.get(key);
      if (row.busy || earlier?.busy) continue;
      const listed = objects.get(key);
      if (listed !== earlier?.generation && listed !== row.generation)
        return false;
    }
    return true;
  };

  /** One complete listing, which must show the stage as this store left it. */
  const listStage = Effect.gen(function* () {
    const before = new Map(
      [...rows].map(([key, { generation, busy }]) => [
        key,
        { generation, busy },
      ])
    );
    const objects = yield* stage.list;
    if (!accountedFor(before, objects)) return yield* close("changing");
    return objects;
  });

  const checkedObject = (key: string, text: string) => {
    const decode = decoders.get(key);
    if (!decode || Option.isNone(decode(text))) return;
    return Option.getOrUndefined(decodeRowObject(text));
  };

  const matchesReceipt = (row: Row, value: RowObject) => {
    if (
      value.status !== row.status ||
      !receiptRows.stands(row.logicalId, value)
    )
      return false;
    if (row.baseline === undefined) row.baseline = value;
    return isDeepStrictEqual(row.baseline, value);
  };

  /** A row's value at this generation is its receipt or this store's own write. */
  const checkRow = (
    key: string,
    row: Row,
    generation: string,
    text: string | undefined
  ) => {
    if (text === undefined) return close("malformed");
    const value = checkedObject(key, text);
    if (!value) return close("malformed");
    if (generation === row.receipt) {
      return matchesReceipt(row, value)
        ? Effect.succeed(text)
        : close("malformed");
    }
    return generation === row.generation &&
      isDeepStrictEqual(row.written, value)
      ? Effect.succeed(text)
      : close("changing");
  };

  const read = Effect.fn("PreviewGrantRetirementState.read")(function* (
    key: string
  ) {
    if (!stage.allowedKey(key)) return yield* failure("scope");
    // BucketState rereads its own lease to release it, even after a
    // conflict. Row drift must still stop every other operation.
    const releasing = key === scope.leaseKey && stage.hasLease();
    const generation = (yield* releasing ? stage.list : listStage).get(key);
    if (generation === undefined) return undefined;
    const text = yield* stage.readAt(key, generation);
    const row = rows.get(key);
    if (row) {
      return {
        text: yield* checkRow(key, row, generation, text),
        version: generation,
      };
    }
    if (text === undefined || Option.isNone(decodeLease(text))) {
      return yield* failure("malformed");
    }
    return { text, version: generation };
  });

  // Distinct row changes may overlap. A removal check needs every
  // generation confirmed, so it takes all permits during its listing.
  // Lease renewals remain independent.
  const rowAccess = Semaphore.makeUnsafe(rows.size);

  const retainedCommitted = () =>
    [...rows.values()].every(
      (row) =>
        row.role.kind !== "retained" || (row.phase === "committed" && !row.busy)
    );

  const canRetire = (baseline: RowObject) =>
    (!leaves || isLeaf(baseline)) &&
    (!destroys || baseline.removalPolicy === "destroy");

  /** Whether `value` is the one write this row may get, at its receipt. */
  const allowedWrite = (row: Row, value: RowObject) => {
    const { baseline, role } = row;
    if (row.phase !== "receipt" || baseline === undefined) return false;
    switch (role.kind) {
      case "retained":
        return dropsDownstream(baseline, value, role.removals);
      case "retired":
        return (
          retainedCommitted() &&
          canRetire(baseline) &&
          marksDeleting(baseline, value, row.status)
        );
      case "stable":
        return false;
    }
  };

  /** Runs one change of `row`; any failure, even interruption, closes. */
  const change = <A>(
    row: Row,
    request: () => Effect.Effect<A, StateStoreError>
  ) => {
    row.busy = true;
    return Effect.suspend(() =>
      closed ? Effect.fail(failure("closed")) : request()
    ).pipe(
      Effect.onError(() =>
        Effect.sync(() => {
          closed = true;
        })
      ),
      rowAccess.withPermit,
      Effect.onExit((exit) =>
        Effect.sync(() => {
          row.busy = false;
          if (Exit.isFailure(exit)) closed = true;
        })
      )
    );
  };

  const requireLease = stage.requireLease(() => !closed);

  const writeRow = (
    row: Row,
    key: string,
    body: string,
    condition: WriteCondition | undefined
  ) =>
    Effect.suspend(() => {
      if (closed) return Effect.fail(failure("closed"));
      // Alchemy writes rows unconditionally; the store owns their
      // conditions. Two changes of one row would race for one generation.
      if (row.busy) return close("closed");
      if (condition !== undefined || byteLength(body) > maxRowBytes)
        return close("scope");
      const value = checkedObject(key, body);
      if (!value || !allowedWrite(row, value)) return close("scope");
      const next: Phase =
        row.role.kind === "retired" ? "deleting" : "committed";
      return change(row, () =>
        requireLease.pipe(
          Effect.andThen(() => stage.upload(key, body, row.receipt)),
          Effect.flatMap((result) =>
            "written" in result
              ? Effect.sync(() => {
                  row.generation = result.written;
                  row.written = value;
                  row.phase = next;
                  return result.written;
                })
              : Effect.fail(
                  failure(result.status === 412 ? "conflict" : "unwritable")
                )
          )
        )
      );
    });

  const deleteRow = (row: Row, key: string, ifVersion: string | undefined) =>
    Effect.suspend(() => {
      if (closed || row.busy) return close("closed");
      const generation = row.generation;
      // Alchemy deletes rows unconditionally; the store owns the condition.
      if (
        ifVersion !== undefined ||
        row.role.kind !== "retired" ||
        row.phase !== "deleting" ||
        generation === undefined ||
        !released
      ) {
        return close("scope");
      }
      // BucketState caches lease checks. Serialize the final listing and
      // delete with the other deletes and renewals so a stale check cannot
      // release a row after the lease changed or expired.
      return change(
        row,
        Effect.fn("PreviewGrantRetirementState.deleteMember")(function* () {
          const listing = yield* listStage;
          const now = yield* Clock.currentTimeMillis;
          if (
            closed ||
            !stage.holdsLease(listing, now) ||
            !generationsMatch(listing)
          ) {
            return yield* close("changing");
          }
          const status = yield* stage.deleteAt(key, generation);
          if (status !== 200 && status !== 204) {
            return yield* close(deleteFailures[status] ?? "undeletable");
          }
          row.generation = undefined;
          row.written = undefined;
          row.phase = "deleted";
        }, leaseAccess.withPermit)
      );
    });

  /** Every row where the removal leaves it, with no change in flight. */
  const removalStands = () =>
    !closed &&
    [...rows.values()].every(
      (row) =>
        !row.busy &&
        row.baseline !== undefined &&
        row.phase === removedPhase[row.role.kind]
    );

  const generationsMatch = (current: ReadonlyMap<string, string>) =>
    [...rows].every(([key, row]) => current.get(key) === row.generation);

  /** Checks the removal under every permit; `release` opens the deletes. */
  const checkRemoval = (release: boolean) =>
    Effect.suspend(() => {
      if (!removalStands()) return Effect.succeed(false);
      return Effect.gen(function* () {
        if (!removalStands() || !stage.hasLease()) return false;
        const current = yield* listStage;
        const now = yield* Clock.currentTimeMillis;
        const owned =
          removalStands() &&
          stage.holdsLease(current, now) &&
          generationsMatch(current);
        if (owned && release) released = true;
        return owned;
      }).pipe(leaseAccess.withPermits(1), rowAccess.withPermits(rows.size));
    });

  const ownsRemoval = () => checkRemoval(false);
  const confirmRemoval = () => checkRemoval(true);

  const confirmed = () => {
    if (closed || !released) return undefined;
    const generations: Record<string, string> = {};
    for (const row of rows.values()) {
      if (
        row.busy ||
        row.baseline === undefined ||
        row.phase !== confirmedPhase[row.role.kind]
      ) {
        return undefined;
      }
      if (row.generation !== undefined) {
        generations[row.logicalId] = row.generation;
      }
    }
    return Object.freeze(generations);
  };

  // Alchemy may have received the last row DELETE after losing the
  // lease. Before returning a receipt, check the surviving rows afresh.
  const verifiedGenerations = Effect.gen(function* () {
    if (!confirmed() || !stage.hasLease()) return;
    const current = yield* listStage;
    const now = yield* Clock.currentTimeMillis;
    if (stage.holdsLease(current, now) && generationsMatch(current))
      return confirmed();
  }).pipe(leaseAccess.withPermit, rowAccess.withPermits(rows.size));

  const objects: BucketObjects = {
    listKeys: (prefix) =>
      prefix === scope.prefix
        ? listStage.pipe(Effect.map((objects) => [...objects.keys()]))
        : Effect.fail(failure("scope")),
    listChildren: () => Effect.fail(failure("scope")),
    read,
    write: (key, body, condition) => {
      if (key === scope.leaseKey && !closed)
        return stage.writeLease(body, condition);
      const row = rows.get(key);
      if (row) return writeRow(row, key, body, condition);
      // A write of any other key is a row this deploy must not hold.
      return close("scope");
    },
    delete: (key, ifVersion) => {
      if (key === scope.leaseKey) return stage.deleteLease(ifVersion);
      const row = rows.get(key);
      if (row) return deleteRow(row, key, ifVersion);
      return close("scope");
    },
    // Never a stage-wide delete.
    deleteMany: () => close("scope"),
  };
  return {
    objects,
    ownsRemoval,
    confirmRemoval,
    confirmed,
    verifiedGenerations,
  };
};

export type RetirementState = Effect.Effect<
  StateService &
    PreviewGrantRetirementChecks & {
      readonly verifiedGenerations: Effect.Effect<
        ReturnType<PreviewGrantRetirementChecks["confirmed"]>,
        StateStoreError
      >;
    },
  StateStoreError,
  Scope.Scope | SecureRandom.SecureRandom
>;

/**
 * The store for `retirement`, which only the retirement modules derive.
 * Fails with the fixed scope failure before any request when `retirement`
 * is undefined or `generations` are not exactly its logical IDs.
 */
export const retirementState = (
  id: string,
  { prNumber, accessToken, request }: StageAccess,
  generations: Readonly<Record<string, string>>,
  retirement: Retirement | undefined,
  receiptRows: ReceiptRows
): RetirementState => {
  const scopeFailure = new StateStoreError({ message: failureMessages.scope });
  if (retirement === undefined) return Effect.fail(scopeFailure);
  const receipt = receiptGenerations(retirement.logicalIds, generations);
  if (receipt === undefined) return Effect.fail(scopeFailure);
  return Effect.try({
    try: () =>
      stageKeys(
        retirement.stack ?? previewEnvironmentState.stack,
        retirement.logicalIds,
        prNumber
      ),
    catch: () => scopeFailure,
  }).pipe(
    Effect.flatMap((scope) => {
      const { objects, ...checks } = objectBackend(
        scope,
        { accessToken, request },
        receipt,
        retirement,
        receiptRows
      );
      return makeBucketState({
        id,
        label: "Cloud Storage",
        objects: Effect.succeed(objects),
      }).pipe(Effect.map((service) => ({ ...service, ...checks })));
    })
  );
};

export const refuseScope = () =>
  Effect.fail(new StateStoreError({ message: failureMessages.scope }));

export const stageOptionKeys = [
  "prNumber",
  "accessToken",
  "request",
  "generations",
];
const deliveryOptionKeys = new Set<PropertyKey>([...stageOptionKeys, "stepId"]);
const registryOptionKeys = new Set<PropertyKey>(stageOptionKeys);

/** Valid stage access and no option beyond `keys`, symbols included. */
export const onlyOptions = (
  options: StageAccess,
  keys: ReadonlySet<PropertyKey>
) =>
  isStageAccess(options) &&
  Reflect.ownKeys(options).every((key) => keys.has(key));

/** A grant retirement store whose receipt rows read as `receiptRows`. */
const grantRetirementState =
  (id: string, receiptRows: ReceiptRows) =>
  (options: PreviewGrantRetirementStateOptions): RetirementState =>
    Effect.suspend(() => {
      if (!isStageAccess(options)) return refuseScope();
      const { generations, publishing, action } = options;
      return retirementState(
        id,
        options,
        generations,
        retirementOf(publishing, action),
        receiptRows
      );
    });

/** A queue removal store whose receipt rows read as `receiptRows`. */
const queueRemovalState =
  (id: string, receiptRows: ReceiptRows) =>
  (options: PreviewQueueRemovalStateOptions): RetirementState =>
    Effect.suspend(() => {
      if (!isStageAccess(options)) return refuseScope();
      const { generations, remaining } = options;
      return retirementState(
        id,
        options,
        generations,
        queueRemovalOf(remaining),
        receiptRows
      );
    });

/** A delivery retirement store whose receipt rows read as `receiptRows`. */
const deliveryRetirementState =
  (id: string, receiptRows: ReceiptRows) =>
  (options: PreviewDeliveryRetirementStateOptions): RetirementState =>
    Effect.suspend(() => {
      if (!onlyOptions(options, deliveryOptionKeys)) return refuseScope();
      const { generations, stepId } = options;
      return retirementState(
        id,
        options,
        generations,
        deliveryRetirementOf(stepId),
        receiptRows
      );
    });

/**
 * Alchemy's bucket state for withdrawing one direct grant group from
 * a PR's environment stage. The action and the current set of publishers
 * determine every surviving logical ID, each read `created`. Fails with a
 * fixed `StateStoreError` before any request for an invalid PR number, a
 * token that is not a redacted bearer token, a missing transport, a
 * `publishing` list that is not a nonempty list of distinct topics in
 * canonical order, or generations that are not exactly the receipt's
 * logical IDs at canonical generations. The lease is bound to the ambient
 * scope.
 */
export const makePreviewGrantRetirementState = grantRetirementState(
  "gcs-preview-grant-retirement",
  createdRows
);

/**
 * `makePreviewGrantRetirementState` for a stage whose three services were
 * updated: each service row must read as a standing, `updated` Cloud Run
 * service with no `old` value, no interrupted marker and the `destroy`
 * removal policy, and keeps that status when it drops a retired grant's
 * edge. Every other row reads `created`. Same options, checks and failures.
 */
export const makeUpdatedGrantRetirementState = grantRetirementState(
  "gcs-preview-updated-grant-retirement",
  updatedServiceRows
);

/**
 * Alchemy's bucket state for removing the first remaining queue of a PR's
 * environment stage once no topic publishes. The remaining queues
 * determine every surviving logical ID: the foundation's and closed
 * services' other rows and those queues, each read `created`. Only the
 * first remaining queue's row may be written, once, as `deleting`, and
 * deleted after `confirmRemoval()`; every other row stays at its receipt
 * generation. Fails with a fixed `StateStoreError` before any request for
 * an invalid PR number, a token that is not a redacted bearer token, a
 * missing transport, a `remaining` list that is not a nonempty suffix of
 * `previewQueueTopics`, or generations that are not exactly the receipt's
 * logical IDs at canonical generations. The lease is bound to the ambient
 * scope.
 */
export const makePreviewQueueRemovalState = queueRemovalState(
  "gcs-preview-queue-removal",
  createdRows
);

/**
 * `makePreviewQueueRemovalState` for a stage whose three services were
 * updated: each service row must read as a standing, `updated` Cloud Run
 * service with no `old` value, no interrupted marker and the `destroy`
 * removal policy. Every other row reads `created`. Same options, checks and
 * failures.
 */
export const makeUpdatedQueueRemovalState = queueRemovalState(
  "gcs-preview-updated-queue-removal",
  updatedServiceRows
);

/**
 * Alchemy's bucket state for retiring one step of a closed, drained PR's
 * delivery stack after its last queue is gone. The canonical step ID
 * determines every surviving logical ID: the step's rows and every later
 * step's rows, each read `created`. Only the declared edges to the step's
 * rows may leave their immediate parents, each parent written once at its
 * receipt generation, before each of the step's rows, a `created` leaf with
 * no bindings, no interrupted marker and the `destroy` removal policy, may
 * be written once as `deleting` and deleted after `confirmRemoval()`. Every
 * other row stays at its receipt generation. Fails with a fixed
 * `StateStoreError` before any request for an invalid PR number, a token
 * that is not a redacted bearer token, a missing transport, a step ID that
 * is not one of `previewDeliverySteps`, any other option, or generations
 * that are not exactly the receipt's logical IDs at canonical generations.
 * The lease is bound to the ambient scope.
 */
export const makePreviewDeliveryRetirementState = deliveryRetirementState(
  "gcs-preview-delivery-retirement",
  createdRows
);

/**
 * `makePreviewDeliveryRetirementState` for a stage whose three services
 * were updated: each service row still in the stage, surviving or retiring,
 * must read as a standing, `updated` Cloud Run service with no `old` value,
 * no interrupted marker and the `destroy` removal policy. A surviving
 * service keeps `updated` when it drops its invoker grant's edge; a service
 * step marks its service `deleting` from `updated`. Every other row reads
 * `created`. Same options, checks and failures.
 */
export const makeUpdatedDeliveryRetirementState = deliveryRetirementState(
  "gcs-preview-updated-delivery-retirement",
  updatedServiceRows
);

export interface PreviewRegistryRetirementStateOptions extends StageAccess {
  /**
   * The image repository's row at the verified generation from the
   * controller: exactly `{ [previewRegistryLogicalId]: generation }`.
   */
  readonly generations: Readonly<Record<string, string>>;
}

/**
 * Alchemy's bucket state for removing one PR's image repository from its
 * registry stack, `${previewRegistryStack}/${environmentId}/`. The stage
 * holds only the repository's row, which must be read at its receipt
 * generation as a `created` leaf with no bindings, no interrupted marker
 * and the `destroy` removal policy. It may be written once as `deleting`,
 * otherwise identical, and deleted at that generation only after
 * `confirmRemoval()`, under this store's unexpired lease and a fresh
 * listing. Nothing survives: `confirmed()` answers an empty record once the
 * row is gone. No stage delete, no other key, no stack output. Fails with a
 * fixed `StateStoreError` before any request for an invalid PR number, a
 * token that is not a redacted bearer token, a missing transport, any
 * other option, or generations that are not exactly the repository's row
 * at one canonical generation. The lease is bound to the ambient scope.
 */
export const makePreviewRegistryRetirementState = (
  options: PreviewRegistryRetirementStateOptions
): RetirementState =>
  Effect.suspend(() => {
    if (!onlyOptions(options, registryOptionKeys)) return refuseScope();
    return retirementState(
      "gcs-preview-registry-retirement",
      options,
      options.generations,
      registryRetirement,
      createdRows
    );
  });
