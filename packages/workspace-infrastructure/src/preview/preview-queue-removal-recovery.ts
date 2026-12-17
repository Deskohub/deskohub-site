import {
  interruptedMarkers,
  settledAfterUpdate,
  statusAfterUpdate,
} from "./preview-settled-rows";
// Finish one PR's interrupted queue removal in its environment stage, in
// state only.
//
// A queue removal writes the first remaining queue's row as `deleting`,
// deletes the queue and then deletes that row. When the run stops after the
// provider deleted the queue, the journal already holds the marker's
// generation and digest. This completion removes that marker alone:
//
// 1. Through Alchemy's BucketState, take the stage's lease and read every
//    row at its pin. The survivors are the stage after the removal: the
//    foundation's and closed services' other rows and the later queues,
//    each `created` with no interrupted marker and no edge to the removed
//    queue. The marker is the removed queue's row at its journaled
//    generation and digest: a `deleting`, non-adopted, top-level leaf
//    `GCP.CloudTasks.Queue` row with exactly the PR's queue props and
//    identity from `previewFoundationQueues`.
// 2. Ask the caller's `authorize` callback, once, whether the queue is gone
//    for good. Its `owned()` argument checks a fresh complete listing and
//    this run's live lease.
// 3. Read every row again, then delete the marker row once, only at its
//    pinned generation, after a final listing under the live lease.
//
// `finishUpdatedQueueMarker` finishes the same removal after the stage's
// services were updated: there each service survivor is an `updated`
// `GCP.Run.Service` row with the `destroy` removal policy and no `old`
// snapshot, and every other survivor is still `created`.
//
// No row is ever written, not even the marker: Alchemy's Apply would
// rewrite it before deleting. Nothing is retried, and no request leaves the
// stage's objects. Every doubt closes the run and answers `undefined`.

import { isDeepStrictEqual } from "node:util";
import {
  previewEnvironmentResources,
  previewEnvironmentState,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { generationPattern } from "@deskohub/workspace-cloud-run/preview-provider";
import { sha256JsonHex } from "@deskohub/workspace-cloud-run/sha256";
import { type BucketObjects, makeBucketState } from "alchemy/State/BucketState";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  type PreviewQueueTopic,
  remainingQueueTopics,
} from "./preview-environment-queues";
import { previewQueueStateContract } from "./preview-foundation-queues";
import { postDrainLogicalIds } from "./preview-grant-retirement-state";
import {
  decodeLease,
  decodeRowObject,
  isStageAccess,
  makeStageObjects,
  type RowObject,
  receiptGenerations,
  rowDecoder,
  type StageAccess,
  type StageFailure,
  type StageKeys,
  stageKeys,
} from "./preview-stage-objects";

export interface PreviewQueueMarkerOptions extends StageAccess {
  /**
   * Every surviving row after the removal, each at its verified
   * generation: exactly `postDrainLogicalIds(remaining.slice(1))`.
   */
  readonly generations: Readonly<Record<string, string>>;
  /**
   * The queues that existed before the interrupted removal, a nonempty
   * suffix of `previewQueueTopics`. Only the first one's row is deleted.
   */
  readonly remaining: ReadonlyArray<PreviewQueueTopic>;
  /** The journaled generation of the removed queue's `deleting` row. */
  readonly markerGeneration: string;
  /**
   * The journaled digest of that row's JSON value: `sha256JsonHex`, as
   * lowercase hex.
   */
  readonly markerDigest: string;
  /**
   * Called once, after every row was read and checked. Resolve to `true`
   * only when the queue is gone and deleting its row is authorized.
   * `owned()` answers whether a fresh complete listing still shows every
   * row at its pin and this run's unexpired lease.
   */
  readonly authorize: (owned: () => Promise<boolean>) => Promise<boolean>;
  /** A separate, final decision after re-reading all rows at their pins. */
  readonly recheck: (owned: () => Promise<boolean>) => Promise<boolean>;
}

const failures = {
  scope:
    "The preview queue removal recovery refused an operation outside its marker",
  unreadable: "The preview queue removal recovery could not read the stage",
  foreign:
    "The preview environment stage holds an object the queue removal recovery does not own",
  malformed: "The preview queue removal recovery found an unexpected row",
  changing: "The preview queue removal recovery stage changed outside this run",
  unwritable: "The preview queue removal recovery could not write its lease",
  conflict: "The preview queue removal marker changed outside this run",
  closed: "The preview queue removal recovery is closed after a failure",
  undeletable: "The preview queue removal recovery could not delete the marker",
} as const satisfies Record<StageFailure, string>;

const userAgent = "Deskohub-Workspace-Preview-Queue-Removal-Recovery";

const strict = { onExcessProperty: "error" } as const;

/** The journaled marker's canonical generation and lowercase hex digest. */
const decodeMarker = Schema.decodeUnknownOption(
  Schema.Struct({
    markerGeneration: Schema.String.check(Schema.isPattern(generationPattern)),
    markerDigest: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  }),
  strict
);

/** Exactly the journaled queue row with only its status changed. */
const markerCheck = (queue: ReturnType<typeof previewQueueStateContract>) => {
  const logicalId = queue.id;
  const decode = Schema.decodeUnknownOption(
    Schema.fromJsonString(
      Schema.Struct({
        kind: Schema.optionalKey(Schema.Literal("resource")),
        status: Schema.Literal("deleting"),
        resourceType: Schema.Literal("GCP.CloudTasks.Queue"),
        fqn: Schema.Literal(logicalId),
        logicalId: Schema.Literal(logicalId),
        instanceId: Schema.NonEmptyString,
        providerVersion: Schema.Finite,
        downstream: Schema.Tuple([]),
        bindings: Schema.Tuple([]),
        props: Schema.Unknown,
        attr: Schema.Record(Schema.String, Schema.Unknown),
        removalPolicy: Schema.optionalKey(Schema.Literal("destroy")),
        providerMode: Schema.optionalKey(Schema.Literal("live")),
      })
    ),
    strict
  );
  return (text: string) => {
    const row = Option.getOrUndefined(decode(text));
    return (
      row !== undefined &&
      isDeepStrictEqual(row.props, queue.props) &&
      queue.matches(row.attr)
    );
  };
};

type SurvivorCheck = (
  logicalId: string
) => (text: string, value: RowObject) => boolean;

/** Every survivor `created`. */
const createdSurvivors: SurvivorCheck = (logicalId) => {
  const decode = rowDecoder(logicalId, Schema.Literal("created"));
  return (text) => Option.isSome(decode(text));
};

/**
 * Each service survivor a settled `updated` Cloud Run service row; every
 * other survivor `created`.
 */
const updatedSurvivors: SurvivorCheck = (logicalId) => {
  if (statusAfterUpdate(logicalId) === "created")
    return createdSurvivors(logicalId);
  const decode = rowDecoder(logicalId, Schema.Literal("updated"));
  return (text, value) =>
    Option.isSome(decode(text)) && settledAfterUpdate(logicalId, value);
};

/** Whether a surviving row is settled and independent of `target`. */
const survivorCheck = (
  logicalId: string,
  target: string,
  settled: SurvivorCheck
) => {
  const isSettled = settled(logicalId);
  return (text: string, value: RowObject) =>
    isSettled(text, value) &&
    Array.isArray(value.bindings) &&
    Array.isArray(value.downstream) &&
    !value.downstream.includes(target) &&
    interruptedMarkers.every((marker) => !Object.hasOwn(value, marker));
};

interface Row {
  readonly logicalId: string;
  readonly pin: string;
  readonly check: (text: string, value: RowObject) => boolean;
  /** The value read at the pin, once checked. */
  value: RowObject | undefined;
  /** The phase in which the row was last read and checked. */
  readIn: number;
}

interface Recovery {
  readonly keys: StageKeys;
  readonly access: Omit<StageAccess, "prNumber">;
  readonly survivors: ReadonlyMap<string, string>;
  readonly target: string;
  readonly markerGeneration: string;
  readonly markerDigest: string;
  readonly isMarker: (text: string) => boolean;
  readonly settled: SurvivorCheck;
}

/** The stage objects one recovery may touch, and its checks. */
const recoveryBackend = ({
  keys,
  access,
  survivors,
  target,
  markerGeneration,
  markerDigest,
  isMarker,
  settled,
}: Recovery) => {
  const stage = makeStageObjects({
    failures,
    userAgent,
    keys,
    accessToken: access.accessToken,
    request: access.request,
  });
  const { failure, leaseAccess } = stage;

  const targetKey = keys.rowKeys.get(target) ?? "";
  const rows = new Map<string, Row>(
    [...keys.rowKeys].map(([logicalId, key]): [string, Row] => [
      key,
      logicalId === target
        ? {
            logicalId,
            pin: markerGeneration,
            check: (text, value) =>
              isMarker(text) && sha256JsonHex(value) === markerDigest,
            value: undefined,
            readIn: -1,
          }
        : {
            logicalId,
            pin: survivors.get(logicalId) ?? "",
            check: survivorCheck(logicalId, target, settled),
            value: undefined,
            readIn: -1,
          },
    ])
  );

  let closed = false;
  /** 0 before authorization, 1 once `authorize` answered `true`. */
  let phase = 0;
  /** Whether the caller's `authorize` callback is running. */
  let asking = false;
  let deleteSent = false;
  let deleted = false;

  const close = (reason: StageFailure) => {
    closed = true;
    return Effect.fail(failure(reason));
  };

  /** Every row at its pin, the marker until this run deleted it. */
  const pinned = (objects: ReadonlyMap<string, string>) =>
    [...rows].every(([key, row]) =>
      key === targetKey && deleted
        ? !objects.has(key)
        : objects.get(key) === row.pin
    );

  const listStage = Effect.gen(function* () {
    const objects = yield* stage.list;
    if (!pinned(objects)) return yield* close("changing");
    return objects;
  }).pipe(Effect.tapError(() => Effect.sync(() => (closed = true))));

  const readRow = Effect.fn("PreviewQueueRemovalRecovery.readRow")(function* (
    key: string,
    row: Row
  ) {
    const text = yield* stage.readAt(key, row.pin);
    const value =
      text === undefined
        ? undefined
        : Option.getOrUndefined(decodeRowObject(text));
    if (text === undefined || value === undefined || !row.check(text, value))
      return yield* close("malformed");
    if (row.value !== undefined && !isDeepStrictEqual(row.value, value))
      return yield* close("changing");
    row.value = value;
    row.readIn = phase;
    return { text, version: row.pin };
  });

  // BucketState reads its own lease again to release it. A changed
  // survivor or a lost delete reply closes the row operations, but
  // must not strand that lease. Keep the token and generation checks.
  const readLease = Effect.gen(function* () {
    const current = yield* stage.hasLease() ? stage.list : listStage;
    const generation = current.get(keys.leaseKey);
    if (generation === undefined) return undefined;
    const text = yield* stage.readAt(keys.leaseKey, generation);
    if (text === undefined || Option.isNone(decodeLease(text)))
      return yield* close("malformed");
    return { text, version: generation };
  });

  const read = Effect.fn("PreviewQueueRemovalRecovery.read")(
    function* (key: string) {
      if (key === keys.leaseKey) return yield* readLease;
      const row = rows.get(key);
      if (!row) return yield* close("scope");
      yield* listStage;
      if (key === targetKey && deleted) return undefined;
      return yield* readRow(key, row);
    },
    Effect.tapError(() => Effect.sync(() => (closed = true)))
  );

  /** Every row was read and checked in the current phase. */
  const allRead = () =>
    [...rows.values()].every(
      (row) => row.value !== undefined && row.readIn === phase
    );

  /** A fresh listing shows every pin and this run's unexpired lease. */
  const stillOwned = Effect.gen(function* () {
    const objects = yield* listStage;
    const now = yield* Clock.currentTimeMillis;
    return !closed && stage.holdsLease(objects, now) && pinned(objects);
  });

  /** The marker, deleted once at its pin, under the live lease. */
  const deleteMarker = Effect.gen(function* () {
    if (closed || deleteSent || phase !== 1 || asking || !allRead()) {
      return yield* close("scope");
    }
    // BucketState caches lease checks. Hold the lease permit through the
    // final listing and the delete so no renewal moves the lease between.
    yield* Effect.gen(function* () {
      if (!(yield* stillOwned)) return yield* close("changing");
      deleteSent = true;
      const status = yield* stage.deleteAt(targetKey, markerGeneration);
      if (status === 412) return yield* close("conflict");
      if (status === 404) return yield* close("changing");
      if (status !== 200 && status !== 204) return yield* close("undeletable");
      deleted = true;
    }).pipe(leaseAccess.withPermits(1));
  }).pipe(Effect.tapError(() => Effect.sync(() => (closed = true))));

  const objects: BucketObjects = {
    listKeys: (prefix) =>
      prefix === keys.prefix
        ? listStage.pipe(Effect.map((listed) => [...listed.keys()]))
        : close("scope"),
    listChildren: () => close("scope"),
    read,
    write: (key, body, condition) =>
      key === keys.leaseKey && !closed
        ? stage.writeLease(body, condition)
        : close("scope"),
    delete: (key, ifVersion) => {
      if (key === keys.leaseKey) return stage.deleteLease(ifVersion);
      // BucketState deletes rows unconditionally; this run owns the pin.
      if (key === targetKey && ifVersion === undefined) return deleteMarker;
      return close("scope");
    },
    deleteMany: () => close("scope"),
  };

  return {
    objects,
    allRead,
    /** The caller's check, while `authorize` runs; any doubt answers false. */
    owned: Effect.suspend(() =>
      !asking || closed || !allRead()
        ? Effect.succeed(false)
        : stillOwned.pipe(leaseAccess.withPermits(1))
    ).pipe(Effect.orElseSucceed(() => false)),
    asking: (running: boolean) => {
      asking = running;
    },
    authorized: () => {
      if (!closed && phase === 0) phase = 1;
    },
    isClosed: () => closed,
    deleted: () => deleted && !closed,
  };
};

type Backend = ReturnType<typeof recoveryBackend>;

/** Reads every row through `state`, as Alchemy's plan would. */
const readStage = Effect.fn("PreviewQueueRemovalRecovery.readStage")(function* (
  state: Effect.Success<ReturnType<typeof makeBucketState>>,
  request: { readonly stack: string; readonly stage: string },
  ids: ReadonlyArray<string>,
  backend: Backend
) {
  const listed = yield* state.list(request);
  if (
    listed.length !== ids.length ||
    !isDeepStrictEqual([...listed].sort(), [...ids].sort())
  ) {
    return false;
  }
  yield* Effect.forEach(ids, (fqn) => state.get({ ...request, fqn }), {
    discard: true,
  });
  return backend.allRead() && !backend.isClosed();
});

interface Checked extends Recovery {
  readonly stageRequest: { readonly stack: string; readonly stage: string };
  readonly ids: ReadonlyArray<string>;
  readonly authorize: PreviewQueueMarkerOptions["authorize"];
  readonly recheck: PreviewQueueMarkerOptions["recheck"];
}

// Keep each lease proof local to the decision that requested it.
const decide = Effect.fn("PreviewQueueRemovalRecovery.decide")(function* (
  backend: Backend,
  decision: PreviewQueueMarkerOptions["authorize"]
) {
  const context = yield* Effect.context<never>();
  let active = true;
  const owned = async () =>
    active && (await Effect.runPromiseWith(context)(backend.owned)) && active;
  backend.asking(true);
  const answer = yield* Effect.tryPromise(() => decision(owned)).pipe(
    Effect.timeout("30 seconds"),
    Effect.ensuring(
      Effect.sync(() => {
        active = false;
        backend.asking(false);
      })
    )
  );
  return answer === true;
});

const recover = Effect.fn("PreviewQueueRemovalRecovery.recover")(
  function* ({ stageRequest, ids, authorize, recheck, ...recovery }: Checked) {
    const backend = recoveryBackend(recovery);
    const state = yield* makeBucketState({
      id: "gcs-preview-queue-removal-recovery",
      label: "Cloud Storage",
      objects: Effect.succeed(backend.objects),
    });
    if (!(yield* readStage(state, stageRequest, ids, backend))) return false;

    if (!(yield* decide(backend, authorize))) return false;
    backend.authorized();

    if (!(yield* readStage(state, stageRequest, ids, backend))) return false;
    if (!(yield* decide(backend, recheck))) return false;
    yield* state.delete({ ...stageRequest, fqn: recovery.target });
    return backend.deleted();
  },
  Effect.scoped,
  Effect.provide(SecureRandom.layerWebCrypto)
);

/** Every option, read once, or nothing when any is out of shape. */
const checkedOptions = (
  options: PreviewQueueMarkerOptions,
  settled: SurvivorCheck
): Checked | undefined => {
  const {
    prNumber,
    accessToken,
    request,
    generations,
    remaining,
    markerGeneration,
    markerDigest,
    authorize,
    recheck,
  } = options;
  const marker = decodeMarker({ markerGeneration, markerDigest });
  if (
    !isStageAccess({ prNumber, accessToken, request }) ||
    Option.isNone(marker) ||
    !(authorize instanceof Function) ||
    !(recheck instanceof Function)
  ) {
    return;
  }
  const queues = Option.getOrUndefined(remainingQueueTopics(remaining));
  const [removed] = queues ?? [];
  if (queues === undefined || removed === undefined) return;
  const survivors = receiptGenerations(
    postDrainLogicalIds(queues.slice(1)),
    generations
  );
  if (survivors === undefined) return;
  const resources = previewEnvironmentResources({
    repositoryId: deskohubRepositoryId,
    prNumber,
  });
  const queue = previewQueueStateContract(resources, removed);
  const target = queue.id;
  const isMarker = markerCheck(queue);
  const ids = [...survivors.keys(), target];
  const stack = previewEnvironmentState.stack;
  return {
    keys: stageKeys(stack, ids, prNumber),
    access: { accessToken, request },
    survivors,
    target,
    ...marker.value,
    isMarker,
    settled,
    stageRequest: {
      stack,
      stage: resources.environment_id,
    },
    ids,
    authorize,
    recheck,
  };
};

type QueueMarkerResult =
  | { readonly generations: Readonly<Record<string, string>> }
  | undefined;

const finishQueueMarker = async (
  options: PreviewQueueMarkerOptions,
  settled: SurvivorCheck
): Promise<QueueMarkerResult> => {
  try {
    const checked = checkedOptions(options, settled);
    if (checked === undefined) return;
    const exit = await Effect.runPromiseExit(recover(checked));
    if (!Exit.isSuccess(exit) || exit.value !== true) return;
    return Object.freeze({
      generations: Object.freeze(Object.fromEntries(checked.survivors)),
    });
  } catch {
    return;
  }
};

/**
 * Deletes the `deleting` row an interrupted removal of `remaining[0]`'s
 * queue left in the PR's environment stage, and nothing else. Resolves to
 * the surviving rows' generations, exactly `generations`, once that row was
 * deleted at `markerGeneration` under this run's lease. Resolves to
 * `undefined`, never rejecting, for invalid options, any stage that is not
 * exactly the `created` survivors at their pins and the marker at its
 * generation and digest, an `authorize` answer other than `true`, and any
 * failed or uncertain request. A failed or uncertain delete may still have
 * removed the row. Sends requests only to the stage's objects, never writes
 * a row and releases the lease before resolving.
 */
export const finishPreviewQueueMarker = (
  options: PreviewQueueMarkerOptions
): Promise<QueueMarkerResult> => finishQueueMarker(options, createdSurvivors);

/**
 * `finishPreviewQueueMarker` for a stage whose services were updated: each
 * service survivor must be an `updated` `GCP.Run.Service` row with the
 * `destroy` removal policy, no interrupted marker and no `old` snapshot,
 * and every other survivor `created`. Same options, guarantees and
 * refusals otherwise.
 */
export const finishUpdatedQueueMarker = (
  options: PreviewQueueMarkerOptions
): Promise<QueueMarkerResult> => finishQueueMarker(options, updatedSurvivors);
