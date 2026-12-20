import { isStandingRow, statusAfterUpdate } from "./preview-settled-rows";
// The create-only Alchemy state store behind a PR's first preview deploys.
//
// One store owns one stack's stage of the shared preview state bucket,
// `${stack}/${environmentId}/`, which may hold only the store's fixed rows
// and the stage's deploy lease. The store is Alchemy's own bucket state over
// a narrowed object backend: every request goes through the injected
// transport to a Cloud Storage JSON API URL built from fixed constants and
// the validated PR number, and only these operations exist:
//
// - one complete listing of the stage folder, sized for the rows and the
//   lease, which must hold nothing else;
// - a read of a row or the lease, at the generation that listing named;
// - lease writes and deletes, each conditional on a generation;
// - row writes, after a fresh check of the executing lease generation:
//   each row's first write only creates it
//   (`ifGenerationMatch=0`) and each later one replaces exactly the
//   generation this store last wrote for that row.
//
// The store never deletes a row or touches stack outputs, other keys, the
// parent folder, the bucket, its IAM policy or another stack. Distinct rows
// can be written concurrently. Each keeps its own generation. A row write that overlaps another
// write of the same row, conflicts, fails, is refused or ends without a clear
// answer closes every row write and confirmation for the store's lifetime,
// and nothing is retried here. Errors carry fixed messages only.
//
// A spec may also name settled rows: rows an earlier deploy of the same
// stage confirmed as `created`, each at the exact generation the caller's
// receipt names. Then every listing must show each settled row at the
// generation this store accounts for and each new row only as this store
// wrote it, or the store closes. A settled row reads only as `created`, under
// its own logical ID and FQN. It is written at most once, at the generation
// this store read it, and only to add all of the spec's downstream edges
// for that row to an otherwise identical value: the noop commit Alchemy's
// Apply makes when new dependents appear. Its ownership is never pending.
//
// `makePreviewReopeningState` reuses this backend for the three steps that
// reopen an API-closed, updated preview stage. It takes the same settled
// rows with the service rows as `updated`, holds every settled and new row
// to a standing, destroy-policy value, lets each new IAM Member row only
// progress from `creating` to `created` and adds `ownsReopening()`.

import { isDeepStrictEqual } from "node:util";
import {
  previewAdmissionGrants,
  previewClosedServiceLogicalIds,
  previewEnvironmentState,
  previewFoundationLogicalIds,
  previewPublishingDependents,
  previewPublishingLogicalIds,
  previewRecordStack,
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
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import type { PreviewRecordPlan } from "./preview-deployment-secret";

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
  type StageRequest,
  stageKeys,
} from "./preview-stage-objects";

/** Sends one request; the store builds every URL and option. */
export type FirstCreateStateRequest = StageRequest;

export type FirstCreateStateOptions = StageAccess;

export type FirstCreateFailure = StageFailure;

/** What one store owns, fixed by its module rather than by its caller. */
export interface FirstCreateStateSpec {
  /** Alchemy's store id. */
  readonly id: string;
  readonly userAgent: string;
  /** The fixed message of each failure. */
  readonly failures: Readonly<Record<FirstCreateFailure, string>>;
  readonly stack: string;
  /** The top-level logical IDs whose rows this store creates. */
  readonly logicalIds: ReadonlyArray<string>;
  /** A deployment that adds only leaves must also match this resource type. */
  readonly leafType?: string;
  /**
   * The top-level logical IDs whose rows the stage already holds as
   * `created`, each with the FQNs a write may add to its `downstream`:
   * only IDs from `logicalIds`. No settled ID is one of `logicalIds`.
   */
  readonly settled?: Readonly<Record<string, ReadonlyArray<string>>>;
}

/** A store with settled rows also takes each row's receipt generation. */
export interface SettledFirstCreateStateOptions
  extends FirstCreateStateOptions {
  /** Exactly the spec's settled logical IDs, each at its generation. */
  readonly generations: Readonly<Record<string, string>>;
}

export interface FirstCreateChecks {
  /**
   * Whether this store just wrote `logicalId`'s row as `creating`, still
   * holds a live lease, and a fresh listing shows the row, the lease and
   * every other row at the generations this store accounts for.
   */
  readonly ownsPending: (
    logicalId: string
  ) => Effect.Effect<boolean, StateStoreError>;
  /**
   * Each row's generation, once every row this store owns stands settled as
   * `created` by its own writes and no write failed. With settled rows, the
   * map also holds each of them, once this store read it at its receipt
   * generation or wrote it.
   */
  readonly confirmed: () => Readonly<Record<string, string>> | undefined;
}

/**
 * Whether `next` adds exactly the declared dependents to `previous`.
 * Preserve every previous dependent and every other field.
 */
const appendsDownstream = (
  previous: RowObject,
  next: RowObject,
  additions: ReadonlySet<string>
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
  const all = new Set(edges.value);
  const added = edges.value.filter((edge) => !kept.has(edge));
  return (
    kept.size === old.value.length &&
    all.size === edges.value.length &&
    old.value.every((edge) => all.has(edge)) &&
    added.length > 0 &&
    added.length === additions.size &&
    added.every((edge) => additions.has(edge))
  );
};

type Cursor =
  | "unwritten"
  | { readonly generation: string; readonly status: string };

/** What a store accepts beyond its fixed keys, conditions and edges. */
interface RowPolicy {
  /** The status each settled row holds at its receipt generation. */
  readonly settledStatus: (logicalId: string) => string;
  /** Whether a settled row's receipt value may stand in this stage. */
  readonly settledValue: (value: RowObject) => boolean;
  /** Whether a new row at `cursor` may be written as `value`. */
  readonly creates: (cursor: Cursor, value: RowObject) => boolean;
}

/** The first deploys: every settled row `created`, any new row value. */
const firstCreatePolicy: RowPolicy = {
  settledStatus: () => "created",
  settledValue: () => true,
  creates: () => true,
};

interface Settled {
  readonly additions: ReadonlySet<string>;
  /** The row as read at its receipt generation, before this store wrote it. */
  baseline: RowObject | undefined;
  /** Set once this store starts its only write of the row. */
  appended: boolean;
  readonly receipt: string;
}

interface Row {
  readonly logicalId: string;
  readonly decode: ReturnType<typeof rowDecoder>;
  /**
   * Unwritten until the first create succeeds, then this store's last
   * write. A settled row starts at its receipt generation.
   */
  cursor: Cursor;
  writing: boolean;
  readonly settled?: Settled;
}

/** The bucket, stage folder, lease and row keys of one PR's stage. */
const stageScope = (
  { stack, logicalIds, settled = {} }: FirstCreateStateSpec,
  prNumber: number,
  leaseOnly: boolean
) => {
  const created = new Set(logicalIds);
  if (
    (leaseOnly
      ? stack !== previewRecordStack ||
        logicalIds.length !== 0 ||
        Object.keys(settled).length === 0
      : logicalIds.length === 0) ||
    !Object.values(settled).every(
      (additions) =>
        new Set(additions).size === additions.length &&
        additions.every((id) => created.has(id))
    )
  ) {
    throw new Error("invalid logical IDs");
  }
  return stageKeys(stack, [...logicalIds, ...Object.keys(settled)], prNumber);
};

const objectBackend = (
  spec: FirstCreateStateSpec,
  scope: StageKeys,
  { accessToken, request }: Omit<FirstCreateStateOptions, "prNumber">,
  receipt: ReadonlyMap<string, string>,
  policy: RowPolicy
) => {
  const stage = makeStageObjects({
    failures: spec.failures,
    userAgent: spec.userAgent,
    keys: scope,
    accessToken,
    request,
  });
  const { failure, leaseAccess } = stage;

  const rows = new Map<string, Row>(
    [...scope.rowKeys].map(([logicalId, key]): [string, Row] => {
      const additions = spec.settled?.[logicalId];
      const generation = receipt.get(logicalId);
      if (additions === undefined || generation === undefined) {
        return [
          key,
          {
            logicalId,
            decode: rowDecoder(logicalId),
            cursor: "unwritten",
            writing: false,
          },
        ];
      }
      const status = policy.settledStatus(logicalId);
      return [
        key,
        {
          logicalId,
          decode: rowDecoder(logicalId, Schema.Literal(status)),
          cursor: { generation, status },
          writing: false,
          settled: {
            additions: new Set(additions),
            baseline: undefined,
            appended: false,
            receipt: generation,
          },
        },
      ];
    })
  );
  /** With settled rows, every listing must show the stage as this store left it. */
  const accounting = receipt.size > 0;

  // Any doubt about any row closes every row write and confirmation.
  let closed = false;

  const cursorGeneration = (cursor: Cursor) =>
    cursor === "unwritten" ? undefined : cursor.generation;

  // Listings can race a row upload, including a complete upload between
  // dispatch and receipt. No in-flight allowance extends to ownsPending:
  // its listing runs only after every row upload has finished.
  const accountedFor = (
    before: ReadonlyMap<
      string,
      { generation: string | undefined; writing: boolean }
    >,
    objects: ReadonlyMap<string, string>
  ) => {
    for (const [key, row] of rows) {
      const earlier = before.get(key);
      if (row.writing || earlier?.writing) continue;
      const listed = objects.get(key);
      if (
        listed !== earlier?.generation &&
        listed !== cursorGeneration(row.cursor)
      )
        return false;
    }
    return true;
  };

  /** The stage's objects by name and generation, from one complete listing. */
  const listStage = Effect.gen(function* () {
    // A write may land while the listing is in flight: either side holds.
    const before = new Map(
      [...rows].map(([key, row]) => [
        key,
        { generation: cursorGeneration(row.cursor), writing: row.writing },
      ])
    );
    const objects = yield* stage.list;
    if (accounting && !accountedFor(before, objects)) {
      closed = true;
      return yield* failure("changing");
    }
    return objects;
  });

  const pinBaseline = (settled: Settled, generation: string, text: string) => {
    if (
      settled.appended ||
      settled.baseline !== undefined ||
      generation !== settled.receipt
    )
      return true;
    const value = decodeRowObject(text);
    if (Option.isNone(value) || !policy.settledValue(value.value)) return false;
    settled.baseline = value.value;
    return true;
  };

  const checkContents = Effect.fn("PreviewFirstCreateState.checkContents")(
    function* (key: string, generation: string, text: string | undefined) {
      const row = rows.get(key);
      const wellFormed = row
        ? Option.isSome(row.decode(text))
        : Option.isSome(decodeLease(text));
      if (text === undefined || !wellFormed) {
        if (row?.settled) closed = true;
        return yield* failure("malformed");
      }
      if (row?.settled && !pinBaseline(row.settled, generation, text)) {
        closed = true;
        return yield* failure("malformed");
      }
      return text;
    }
  );

  const read = Effect.fn("PreviewFirstCreateState.read")(function* (
    key: string
  ) {
    if (!stage.allowedKey(key)) return yield* failure("scope");
    // A changed row closes the store, but BucketState must still be able
    // to read and conditionally release its own lease. It checks the
    // holder and the pinned lease generation before deletion.
    const releasing = key === scope.leaseKey && stage.hasLease();
    const generation = releasing
      ? yield* stage.leaseGeneration
      : (yield* listStage).get(key);
    if (generation === undefined) return undefined;
    const answer = yield* stage.readAt(key, generation);
    const text = yield* checkContents(key, generation, answer);
    return { text, version: generation };
  });

  // Distinct row uploads may overlap. An ownership check needs every
  // generation confirmed, so it takes all permits during its listing.
  // Lease renewals remain independent.
  const rowAccess = Semaphore.makeUnsafe(rows.size);

  const advanceSettled = (settled: Settled, cursor: Cursor, body: string) => {
    if (
      settled.appended ||
      !settled.baseline ||
      cursor === "unwritten" ||
      cursor.generation !== settled.receipt
    )
      return false;
    const value = decodeRowObject(body);
    if (
      Option.isNone(value) ||
      !appendsDownstream(settled.baseline, value.value, settled.additions)
    )
      return false;
    settled.appended = true;
    return true;
  };

  const createsRow = (cursor: Cursor, body: string) => {
    const value = decodeRowObject(body);
    return Option.isSome(value) && policy.creates(cursor, value.value);
  };

  // BucketState can reuse a recent lease check across provider I/O.
  // Refresh our own generation at the upload boundary. Release this
  // permit before the upload so distinct rows and renewals can overlap.
  const requireLease = Effect.gen(function* () {
    if (closed || !stage.hasLease()) return yield* failure("changing");
    const current = yield* stage.list;
    const now = yield* Clock.currentTimeMillis;
    if (closed || !stage.holdsLease(current, now))
      return yield* failure("changing");
  }).pipe(leaseAccess.withPermits(1));

  const writeRow = (
    row: Row,
    key: string,
    body: string,
    condition: WriteCondition | undefined
  ) =>
    Effect.suspend(() => {
      if (closed) return Effect.fail(failure("closed"));
      const { cursor, settled } = row;
      const decoded = row.decode(body);
      // Alchemy writes rows unconditionally; the store owns their
      // conditions. Two writes of one row would race for one generation.
      if (
        row.writing ||
        condition !== undefined ||
        byteLength(body) > maxRowBytes ||
        Option.isNone(decoded)
      ) {
        closed = true;
        return Effect.fail(failure(row.writing ? "closed" : "scope"));
      }
      if (
        settled
          ? !advanceSettled(settled, cursor, body)
          : !createsRow(cursor, body)
      ) {
        closed = true;
        return Effect.fail(failure("scope"));
      }
      row.writing = true;
      return Effect.gen(function* () {
        yield* requireLease;
        return yield* stage.upload(
          key,
          body,
          cursor === "unwritten" ? "0" : cursor.generation
        );
      }).pipe(
        Effect.flatMap((result) =>
          "written" in result
            ? Effect.succeed(result.written)
            : Effect.fail(
                failure(result.status === 412 ? "conflict" : "unwritable")
              )
        ),
        Effect.tap((generation) =>
          Effect.sync(() => {
            row.cursor = { generation, status: decoded.value.status };
          })
        ),
        Effect.onError(() =>
          Effect.sync(() => {
            closed = true;
          })
        ),
        rowAccess.withPermit,
        Effect.onExit((exit) =>
          Effect.sync(() => {
            row.writing = false;
            // Even interruption before taking a permit closes the store.
            if (Exit.isFailure(exit)) closed = true;
          })
        )
      );
    });

  // Check all generations together after the controller reauthorizes the
  // write. A valid controller lease cannot vouch for a GCS lease.
  const generationsMatch = (current: ReadonlyMap<string, string>) => {
    for (const [rowKey, row] of rows) {
      if (current.get(rowKey) !== cursorGeneration(row.cursor)) return false;
    }
    return true;
  };

  const ownsPending = (logicalId: string) =>
    Effect.suspend(() => {
      const key = scope.rowKeys.get(logicalId);
      const target = key === undefined ? undefined : rows.get(key);
      if (!target || target.settled) return Effect.fail(failure("scope"));
      const cursor = target.cursor;
      if (
        closed ||
        target.writing ||
        cursor === "unwritten" ||
        cursor.status !== "creating"
      ) {
        return Effect.succeed(false);
      }
      return Effect.gen(function* () {
        if (
          closed ||
          !stage.hasLease() ||
          target.writing ||
          target.cursor !== cursor
        )
          return false;
        const current = yield* listStage;
        const now = yield* Clock.currentTimeMillis;
        if (closed || target.writing || !stage.holdsLease(current, now))
          return false;
        return generationsMatch(current);
      }).pipe(leaseAccess.withPermits(1), rowAccess.withPermits(rows.size));
    });

  const anyWriting = () => [...rows.values()].some((row) => row.writing);

  /**
   * Whether no write is in flight or failed and a fresh listing shows every
   * row where this store accounts for it, under its own unexpired lease.
   */
  const ownsStage = Effect.suspend(() => {
    if (closed || anyWriting()) return Effect.succeed(false);
    return Effect.gen(function* () {
      if (closed || anyWriting() || !stage.hasLease()) return false;
      const current = yield* listStage;
      const now = yield* Clock.currentTimeMillis;
      if (closed || anyWriting() || !stage.holdsLease(current, now))
        return false;
      return generationsMatch(current);
    }).pipe(leaseAccess.withPermits(1), rowAccess.withPermits(rows.size));
  });

  const accountedForDependencies = ({
    baseline,
    appended,
    additions,
  }: Settled) => baseline !== undefined && (additions.size === 0 || appended);

  const confirmed = () => {
    if (closed) return undefined;
    const generations: Record<string, string> = {};
    for (const { logicalId, cursor, writing, settled } of rows.values()) {
      if (
        writing ||
        cursor === "unwritten" ||
        cursor.status !==
          (settled ? policy.settledStatus(logicalId) : "created") ||
        (settled && !accountedForDependencies(settled))
      ) {
        return undefined;
      }
      generations[logicalId] = cursor.generation;
    }
    return Object.freeze(generations);
  };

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
      closed = true;
      return Effect.fail(failure("scope"));
    },
    delete: (key, ifVersion) =>
      key === scope.leaseKey
        ? stage.deleteLease(ifVersion)
        : Effect.fail(failure("scope")),
    deleteMany: () => Effect.fail(failure("scope")),
  };
  return { objects, ownsPending, ownsStage, confirmed };
};

/** Alchemy's bucket state under `policy`, with every check the backend has. */
const makeStageState = (
  spec: FirstCreateStateSpec,
  options: FirstCreateStateOptions | SettledFirstCreateStateOptions,
  policy: RowPolicy,
  leaseOnly = false
) =>
  Effect.suspend(() => {
    const scopeFailure = new StateStoreError({
      message: spec.failures.scope,
    });
    const { prNumber, accessToken, request } = options;
    if (!isStageAccess(options)) return Effect.fail(scopeFailure);
    const receipt =
      spec.settled === undefined
        ? new Map<string, string>()
        : receiptGenerations(
            Object.keys(spec.settled),
            "generations" in options ? options.generations : undefined
          );
    if (receipt === undefined) return Effect.fail(scopeFailure);
    return Effect.try({
      try: () => stageScope(spec, prNumber, leaseOnly),
      catch: () => scopeFailure,
    }).pipe(
      Effect.flatMap((scope) => {
        const { objects, ...checks } = objectBackend(
          spec,
          scope,
          { accessToken, request },
          receipt,
          policy
        );
        return makeBucketState({
          id: spec.id,
          label: "Cloud Storage",
          objects: Effect.succeed(objects),
        }).pipe(Effect.map((service) => ({ service, checks })));
      })
    );
  });

/**
 * Hold the existing record stage while a protected step installs version
 * one. No row may be added, changed or removed. Expose only the lease
 * check, and only after reading every row at its receipt generation.
 */
export const holdPreviewRecordStage = Effect.fn("PreviewRecord.holdStage")(
  function* (
    options: SettledFirstCreateStateOptions,
    plan: PreviewRecordPlan,
    failures: FirstCreateStateSpec["failures"]
  ) {
    const { logicalIds } = plan;
    const { service, checks } = yield* makeStageState(
      {
        id: "deskohub-preview-record",
        stack: previewRecordStack,
        userAgent: "deskohub-preview-record",
        logicalIds: [],
        settled: Object.fromEntries(logicalIds.map((id) => [id, []])),
        failures,
      },
      options,
      firstCreatePolicy,
      true
    );
    const target = {
      stack: previewRecordStack,
      stage: plan.resources.environment_id,
    };
    yield* service.list(target);
    for (const fqn of logicalIds) yield* service.get({ ...target, fqn });
    if (!checks.confirmed() || !(yield* checks.ownsStage)) return;
    return { owned: checks.ownsStage };
  }
);

/**
 * Alchemy's bucket state for one PR's stage of `spec.stack`, reached only
 * through `request`. Fails with the spec's fixed scope error for an invalid
 * PR number, a token that is not a redacted bearer token, or a missing
 * transport, before any request. The lease is bound to the ambient scope.
 */
export const makeFirstCreateState = (
  spec: FirstCreateStateSpec,
  options: FirstCreateStateOptions | SettledFirstCreateStateOptions
): Effect.Effect<
  StateService &
    FirstCreateChecks & {
      /** A fresh view of the executing lease and every accounted-for row. */
      readonly ownsStage: Effect.Effect<boolean, StateStoreError>;
    },
  StateStoreError,
  Scope.Scope | SecureRandom.SecureRandom
> =>
  makeStageState(
    spec,
    options,
    spec.leafType === undefined
      ? firstCreatePolicy
      : leafPolicy(spec.leafType, firstCreatePolicy.settledStatus)
  ).pipe(Effect.map(({ service, checks }) => ({ ...service, ...checks })));

/**
 * One step of reopening an API-closed preview stage whose three services
 * were updated: first the API's invocation grant, then the frontend's
 * workload identity grant, then the enqueue grants.
 */
export type PreviewReopeningStep =
  | "api-access"
  | "frontend-access"
  | "publishing";

/**
 * The PR, the token and transport, the step and its starting stage: exactly
 * every row the step starts from, each at the generation its receipt names.
 */
export interface PreviewReopeningStateOptions
  extends SettledFirstCreateStateOptions {
  readonly step: PreviewReopeningStep;
}

export interface PreviewReopeningChecks extends FirstCreateChecks {
  /**
   * Whether no row write is in flight or failed, this store still holds its
   * live, unexpired lease, and a fresh complete listing shows exactly the
   * lease, every settled row at its receipt generation or this store's one
   * append, and each new row unwritten or where this store's own
   * `creating` or `created` write left it. Check it before each policy write.
   */
  readonly ownsReopening: () => Effect.Effect<boolean, StateStoreError>;
}

const reopeningFailures = {
  scope:
    "The preview reopening state store refused an operation outside its PR's environment stage",
  unreadable: "The preview reopening state could not be read",
  foreign:
    "The preview environment stage holds an object the reopening deploy does not own",
  malformed: "The preview reopening state holds an unexpected object",
  changing: "The preview reopening state changed outside this deploy",
  unwritable: "The preview reopening state could not be written",
  conflict: "A preview reopening row changed outside this deploy",
  closed:
    "Preview reopening row writes are closed after a conflicting or uncertain write",
  undeletable: "The preview reopening lease could not be released",
} as const satisfies Record<FirstCreateFailure, string>;

/** The fixed message of each failure the reopening store can carry. */
export const previewReopeningStateFailures: Readonly<
  Record<FirstCreateFailure, string>
> = reopeningFailures;

const memberType = "GCP.IAM.Member";
// Both the record and reopening stacks add only leaves. The existing
// parents keep their receipts apart from the edges admitted by the spec.
const leafPolicy = (
  resourceType: string,
  settledStatus: RowPolicy["settledStatus"]
): RowPolicy => ({
  settledStatus,
  settledValue: isStandingRow,
  // A new leaf is checkpointed `creating`, then written `created`
  // once, with no dependents of its own.
  creates: (cursor, value) =>
    (cursor === "unwritten"
      ? value.status === "creating"
      : cursor.status === "creating" &&
        (value.status === "creating" || value.status === "created")) &&
    value.resourceType === resourceType &&
    isStandingRow(value) &&
    isDeepStrictEqual(value.downstream, []),
});

const reopeningPolicy = leafPolicy(memberType, statusAfterUpdate);

/** Each starting row, with only the edges one admission grant adds. */
const admissionEdges = (
  starting: ReadonlyArray<string>,
  { logicalId, parents }: { logicalId: string; parents: ReadonlyArray<string> }
) => {
  if (!parents.every((parent) => starting.includes(parent))) {
    throw new Error("invalid admission parents");
  }
  return Object.freeze(
    Object.fromEntries(
      starting.map((id) => [
        id,
        Object.freeze(parents.includes(id) ? [logicalId] : []),
      ])
    )
  );
};

const closedStage = [
  ...previewFoundationLogicalIds,
  ...previewClosedServiceLogicalIds,
];
const apiOpenStage = [...closedStage, previewAdmissionGrants.api.logicalId];
const frontendOpenStage = [
  ...apiOpenStage,
  previewAdmissionGrants.frontend.logicalId,
];

const reopeningState = (
  step: PreviewReopeningStep,
  logicalIds: ReadonlyArray<string>,
  settled: Readonly<Record<string, ReadonlyArray<string>>>
): FirstCreateStateSpec => ({
  id: `gcs-preview-reopening-${step}`,
  userAgent: "Deskohub-Workspace-Preview-Reopening-State",
  failures: reopeningFailures,
  stack: previewEnvironmentState.stack,
  logicalIds,
  settled,
});

const publishingStage = Object.keys(previewPublishingDependents);
if (
  publishingStage.length !== frontendOpenStage.length ||
  !frontendOpenStage.every((id) => publishingStage.includes(id))
) {
  throw new Error("invalid publishing stage");
}

// A map, not an object: a lookup must never coerce or reach the prototype.
const reopeningSteps: ReadonlyMap<string, FirstCreateStateSpec> = new Map([
  [
    "api-access",
    reopeningState(
      "api-access",
      [previewAdmissionGrants.api.logicalId],
      admissionEdges(closedStage, previewAdmissionGrants.api)
    ),
  ],
  [
    "frontend-access",
    reopeningState(
      "frontend-access",
      [previewAdmissionGrants.frontend.logicalId],
      admissionEdges(apiOpenStage, previewAdmissionGrants.frontend)
    ),
  ],
  [
    "publishing",
    reopeningState(
      "publishing",
      previewPublishingLogicalIds,
      previewPublishingDependents
    ),
  ],
]);

const reopeningOptionKeys: ReadonlyArray<PropertyKey> = [
  "accessToken",
  "generations",
  "prNumber",
  "request",
  "step",
];

/** Exactly the five options, as own string keys. */
const hasReopeningKeys = (options: PreviewReopeningStateOptions) => {
  const keys = Reflect.ownKeys(options);
  return (
    keys.length === reopeningOptionKeys.length &&
    keys.every((key) => reopeningOptionKeys.includes(key))
  );
};

/**
 * Alchemy's bucket state for one reopening step of one PR's environment
 * stack, reached only through `request`. Fails with a fixed
 * `StateStoreError` before any request for options beyond the five, an
 * unknown step, an invalid PR number, a token that is not a redacted bearer
 * token, a missing transport, or generations that are not exactly the
 * step's starting rows at canonical generations. The lease is bound to the
 * ambient scope.
 *
 * - `api-access` starts from the draining foundation, the three `updated`
 *   services and the two worker invocation grants, and creates only the
 *   API's invocation grant, recorded on the frontend invoker and the API.
 * - `frontend-access` also starts from that grant and creates only the
 *   frontend's grant, recorded on the frontend invoker and all three
 *   invocation grants.
 * - `publishing` also starts from that grant and creates only the enqueue
 *   grants, recorded on their queues and runtime accounts.
 *
 * Every other row is `created`. Each settled row must carry no `old`
 * value, no interrupted marker and the destroy policy, and is written at
 * most once, only to add its declared edges. `ownsPending` and
 * `confirmed` hold as for `makePreviewPublishingState`, with the services
 * confirmed `updated`.
 */
export const makePreviewReopeningState = (
  options: PreviewReopeningStateOptions
): Effect.Effect<
  StateService & PreviewReopeningChecks,
  StateStoreError,
  Scope.Scope | SecureRandom.SecureRandom
> =>
  Effect.suspend(() => {
    const spec = hasReopeningKeys(options)
      ? reopeningSteps.get(options.step)
      : undefined;
    if (spec === undefined) {
      return Effect.fail(
        new StateStoreError({ message: reopeningFailures.scope })
      );
    }
    return makeStageState(spec, options, reopeningPolicy).pipe(
      Effect.map(
        ({ service, checks: { ownsPending, ownsStage, confirmed } }) => ({
          ...service,
          ownsPending,
          ownsReopening: () => ownsStage,
          confirmed,
        })
      )
    );
  });
