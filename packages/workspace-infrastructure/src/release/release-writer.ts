import { randomBytes } from "node:crypto";
import { sha256Hex } from "@deskohub/workspace-cloud-run/sha256";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import type { WorkspaceStackConfig } from "../config/stack-config";
import {
  requireQuietReleaseServices,
  requireRecordCoversLiveService,
  requireRecordNamesApiRevisions,
} from "./live-release-services";
import {
  ReleaseServiceApply,
  type StackApplyRequest,
} from "./release-platform";
import { ReleaseApplyPending } from "./release-reconciler";
import {
  type ReleaseOperation,
  type ReleaseRecord,
  type ReleaseWriterLock,
  WriterDigest,
} from "./release-record";
import {
  ReleaseRecordStore,
  type StoredReleaseRecord,
} from "./release-record-store";

/**
 * Preview services stay undeclared until IAP and per-SHA worker isolation
 * exist (#1455); a preview must never get an unprotected public service.
 * Every release operation on preview refuses before it reads or writes.
 */
export class PreviewServicesUnprotected extends Data.TaggedError(
  "PreviewServicesUnprotected"
) {
  override get message() {
    return "A preview stage has no protected services, so release commands refuse it. Nothing was changed.";
  }
}

/** The short, printable name of a lock: its digest's first 12 characters. */
export const writerFingerprint = (digest: WriterDigest) => digest.slice(0, 12);

/** How an operator clears a lock once its run is confirmed to have ended. */
const unlockAdvice = (fingerprint: string) =>
  `Confirm that its run has ended and that Cloud Run is not rolling anything out, then run "bun run release unlock --holder ${fingerprint}". Follow "A release that stays locked" in the verify-production-deploy-rollback skill.`;

/** Another writer holds the stage, or left it in doubt. Nothing was written. */
export class ReleaseWriterBusy extends Data.TaggedError("ReleaseWriterBusy")<{
  readonly fingerprint: string;
  readonly operation: ReleaseOperation;
  readonly acquiredAt: string;
  readonly state: ReleaseWriterLock["state"];
}> {
  override get message() {
    const reason =
      this.state === "in-doubt"
        ? "It failed or was interrupted after its deploy started, so some resources may have changed"
        : "It is still running, or was killed before it could record how it ended";
    return `Releases are locked by the "${this.operation}" run ${this.fingerprint}, started ${this.acquiredAt}. ${reason}. This run changed nothing. ${unlockAdvice(this.fingerprint)}`;
  }
}

/** The refusal for a stage whose record holds `lock`. */
export const releaseLockedBy = (lock: ReleaseWriterLock) =>
  new ReleaseWriterBusy({
    fingerprint: writerFingerprint(lock.holderDigest),
    operation: lock.operation,
    acquiredAt: lock.acquiredAt,
    state: lock.state,
  });

/**
 * The record no longer names this writer's lock: an operator unlocked it,
 * so another writer may now own the stage. The run stops without writing.
 */
export class ReleaseWriterLost extends Data.TaggedError("ReleaseWriterLost")<{
  /** The lock the record holds now, if any. */
  readonly heldFingerprint: string | null;
}> {
  override get message() {
    const holder =
      this.heldFingerprint === null
        ? "no run holds it now"
        : `${this.heldFingerprint} holds it now`;
    return `This run no longer holds the release lock: ${holder}. It stopped without recording its result. Check "bun run release status" before trying again.`;
  }
}

/** A stack run of a release stage without a writer token. */
export class ReleaseWriterRequired extends Data.TaggedError(
  "ReleaseWriterRequired"
) {
  override get message() {
    return 'This stage serves releases, so only the release commands may run its stack. Nothing was changed. Use "bun run release plan" or "bun run release deploy".';
  }
}

/**
 * The stack run's mode disagrees with the lock: a plain run (deploy, plan)
 * got a generation fence, or a fenced run (deliver, restore, recover) none.
 */
export class ReleaseWriterModeMismatch extends Data.TaggedError(
  "ReleaseWriterModeMismatch"
)<{
  readonly operation: ReleaseOperation;
  readonly generation: number | null;
}> {
  override get message() {
    return this.generation === null
      ? `The "${this.operation}" run did not name the release generation it applies. Nothing was changed.`
      : `The "${this.operation}" run applies the current release, but was given generation ${this.generation}. Nothing was changed.`;
  }
}

/** `unlock` named a lock the record does not hold. Nothing was cleared. */
export class ReleaseWriterNotHeld extends Data.TaggedError(
  "ReleaseWriterNotHeld"
)<{
  readonly fingerprint: string;
  readonly heldFingerprint: string | null;
}> {
  override get message() {
    return this.heldFingerprint === null
      ? "Releases are not locked, so there is nothing to clear."
      : `${this.fingerprint} does not hold the release lock; ${this.heldFingerprint} does. Nothing was cleared.`;
  }
}

/** A writer's secret token. Only its digest is ever stored or compared. */
export interface ReleaseWriter {
  readonly token: Redacted.Redacted<string>;
  readonly holderDigest: WriterDigest;
  readonly operation: ReleaseOperation;
}

export const writerDigestOf = (token: Redacted.Redacted<string>) =>
  WriterDigest.make(sha256Hex(Redacted.value(token)));

const heldFingerprint = (record: ReleaseRecord) =>
  record.writer === null ? null : writerFingerprint(record.writer.holderDigest);

/** The record names this digest's lock, and its holder is still running. */
const holds = (record: ReleaseRecord, holderDigest: WriterDigest) =>
  record.writer?.holderDigest === holderDigest &&
  record.writer.state === "held";

const requireHeld = (record: ReleaseRecord, holderDigest: WriterDigest) =>
  holds(record, holderDigest)
    ? Effect.void
    : Effect.fail(
        new ReleaseWriterLost({ heldFingerprint: heldFingerprint(record) })
      );

const refusePreview = (config: WorkspaceStackConfig) =>
  config.stage === "preview"
    ? Effect.fail(new PreviewServicesUnprotected())
    : Effect.void;

/** The lock a running operation holds, and whether an apply is in flight. */
export class HeldReleaseWriter extends Context.Service<
  HeldReleaseWriter,
  {
    readonly writer: ReleaseWriter;
    /**
     * True from the start of an apply until its outcome is known, and while
     * a rollback has not recorded what it must undo. A run that ends while
     * it is set leaves the lock in doubt. A writer that took over an
     * unfinished run starts with it set.
     */
    readonly applyInFlight: Ref.Ref<boolean>;
    /**
     * Set when this writer took over a lock left in doubt. Its own finished
     * apply does not end that doubt: only `clearReleaseRecoveryNeeded` does,
     * once readback shows the restored release serving.
     */
    readonly tookOver: boolean;
    /** Set for a cutover's rollback: how long it waits for a plan to work. */
    readonly settling: ReleaseLockTakeover["settling"] | null;
  }
>()("@deskohub/workspace-infrastructure/HeldReleaseWriter") {}

/**
 * Which unfinished run's lock an operation may take over. Only a lock in
 * doubt ever qualifies: its holder wrote that state itself, after its deploy
 * process had exited, so nothing of that run is still working. A lock that
 * is merely held proves no such thing and always refuses.
 */
export interface ReleaseLockTakeover {
  /** Whether this in-doubt lock's run is the one the operation undoes. */
  readonly undoes: (record: ReleaseRecord, lock: ReleaseWriterLock) => boolean;
  /**
   * How long to wait for what the cutover left behind: a rollout it
   * started, or the state lease of a deploy that had to be killed.
   */
  readonly settling: {
    readonly attempts: number;
    readonly spacing: Duration.Duration;
  };
}

/**
 * Prepare to take the stage's writer lock: refuse while any lock exists
 * that `takeover` does not cover, while a release-owned service is rolling
 * out, or over a lost record. `take` writes the lock with a compare-and-set
 * on the version those checks read.
 */
const prepareReleaseWriter = Effect.fn("WorkspaceRelease.prepareReleaseWriter")(
  function* (
    config: WorkspaceStackConfig,
    operation: ReleaseOperation,
    takeover?: ReleaseLockTakeover
  ) {
    yield* refusePreview(config);
    const store = yield* ReleaseRecordStore;
    const current = yield* store.read;
    const held = current.record.writer;
    const takesOver =
      held !== null &&
      held.state === "in-doubt" &&
      takeover?.undoes(current.record, held) === true;
    if (held !== null && !takesOver) {
      return yield* releaseLockedBy(held);
    }
    yield* takeover !== undefined
      ? requireQuietReleaseServices.pipe(
          Effect.retry({
            while: (error) => error._tag === "ReleaseServicesReconciling",
            times: Math.max(0, takeover.settling.attempts - 1),
            schedule: Schedule.spaced(takeover.settling.spacing),
          })
        )
      : requireQuietReleaseServices;
    yield* requireRecordCoversLiveService(current.record);
    // A teardown may drain a stack whose record predates the API rename.
    if (operation !== "destroy") {
      yield* requireRecordNamesApiRevisions(current.record);
    }
    const token = Redacted.make(randomBytes(32).toString("hex"));
    const writer: ReleaseWriter = {
      token,
      holderDigest: writerDigestOf(token),
      operation,
    };
    const acquiredAt = DateTime.formatIso(yield* DateTime.now);
    return {
      writer,
      tookOver: takesOver,
      take: store.write(
        {
          ...current.record,
          writer: {
            holderDigest: writer.holderDigest,
            operation,
            acquiredAt,
            state: "held",
          },
        },
        current.version
      ),
    };
  }
);

/**
 * Release the lock, or mark it in doubt when an apply's outcome is
 * unknown. A lock this writer no longer holds is left alone.
 */
const releaseReleaseWriter = Effect.fn("WorkspaceRelease.releaseReleaseWriter")(
  function* (writer: ReleaseWriter, inDoubt: boolean) {
    const store = yield* ReleaseRecordStore;
    const current = yield* store.read;
    const held = current.record.writer;
    if (held === null || !holds(current.record, writer.holderDigest)) {
      return;
    }
    yield* store.write(
      {
        ...current.record,
        writer: inDoubt ? { ...held, state: "in-doubt" } : null,
      },
      current.version
    );
  }
);

/**
 * Run one operation as the stage's only writer. The lock has no expiry and
 * nothing takes it over: it is released when the operation ends with every
 * change's outcome known. An apply that failed after it started, or a run
 * interrupted or killed during one, leaves the lock blocking every writer
 * until an operator runs `unlock`. The one exception is `takeover`: the
 * restore that undoes an unfinished promotion may replace its in-doubt lock,
 * and keeps the doubt until the restored release is seen serving.
 *
 * The lock only excludes runs that check it. A hosted workflow must run
 * each stage under a concurrency group that never cancels a run in
 * progress: a cancelled run is killed mid-apply, leaves the lock held and
 * forces a break-glass `unlock` (see `unlockReleaseWriter` for what that
 * cannot rule out).
 */
export const withReleaseWriter =
  (
    config: WorkspaceStackConfig,
    operation: ReleaseOperation,
    takeover?: ReleaseLockTakeover
  ) =>
  <A, E, R>(operationEffect: Effect.Effect<A, E, R>) =>
    Effect.uninterruptibleMask(
      Effect.fn("WorkspaceRelease.withReleaseWriter")(function* (restore) {
        // The checks stay interruptible; once the lock is written, the
        // operation's end always releases it or marks it in doubt.
        const { writer, take, tookOver } = yield* restore(
          prepareReleaseWriter(config, operation, takeover)
        );
        yield* take;
        const applyInFlight = yield* Ref.make(tookOver);
        const exit = yield* Effect.exit(
          restore(
            Effect.provideService(operationEffect, HeldReleaseWriter, {
              writer,
              applyInFlight,
              tookOver,
              settling: takeover?.settling ?? null,
            })
          )
        );
        const inDoubt = yield* Ref.get(applyInFlight);
        const released = yield* Effect.exit(
          releaseReleaseWriter(writer, inDoubt)
        );
        // A failed release after a successful operation leaves the lock
        // held, so it must not be reported as a clean finish.
        if (Exit.isSuccess(exit) && Exit.isFailure(released) && !inDoubt) {
          return yield* Effect.failCause(released.cause);
        }
        if (Exit.isFailure(released)) {
          yield* Effect.logError(
            "This run could not record how it ended, so releases stay locked until an operator unlocks them.",
            released.cause
          );
        }
        return yield* exit;
      })
    );

/**
 * One release step under the writer lock: read, confirm the record still
 * names this writer's lock, decide, compare-and-set.
 */
export const runLockedReleaseStep = <A, E, R>(
  step: (
    record: ReleaseRecord
  ) => Effect.Effect<
    { readonly record: ReleaseRecord; readonly result: A },
    E,
    R
  >
) =>
  Effect.gen(function* () {
    const { writer } = yield* HeldReleaseWriter;
    const store = yield* ReleaseRecordStore;
    const current = yield* store.read;
    yield* requireHeld(current.record, writer.holderDigest);
    const { record, result } = yield* step(current.record);
    yield* store.write(record, current.version);
    return result;
  });

/** The stored record, once it is confirmed to still name this writer's lock. */
export const readHeldReleaseRecord = Effect.gen(function* () {
  const { writer } = yield* HeldReleaseWriter;
  const { record } = yield* (yield* ReleaseRecordStore).read;
  yield* requireHeld(record, writer.holderDigest);
  return record;
});

/**
 * The platform was read back in the state this operation meant to reach, so
 * no earlier apply's outcome matters any more.
 */
export const clearReleaseRecoveryNeeded = Effect.gen(function* () {
  const { applyInFlight } = yield* HeldReleaseWriter;
  yield* Ref.set(applyInFlight, false);
});

/**
 * A rollback found a release it must undo and has not recorded that yet, so
 * the record may still name that release as a good one. Ending now leaves the
 * lock in doubt, which is all that keeps the next release from starting.
 */
export const markReleaseRecoveryNeeded = Effect.gen(function* () {
  const { applyInFlight } = yield* HeldReleaseWriter;
  yield* Ref.set(applyInFlight, true);
});

/**
 * The record now holds the pending traffic change, which refuses the next
 * release by itself and lets `recover` finish it. Doubt taken over from an
 * unfinished run stays.
 */
export const trafficChangeRecorded = Effect.gen(function* () {
  const { applyInFlight, tookOver } = yield* HeldReleaseWriter;
  if (!tookOver) {
    yield* Ref.set(applyInFlight, false);
  }
});

/**
 * How often a rollback repeats a plan that failed. A deploy that had to be
 * killed keeps its Alchemy state lease for up to 60 seconds, and every plan
 * fails until it expires. A plan is safe to repeat.
 */
const rollbackPlanRetries = 6;

/**
 * Run the stack for the lock holder. A deploy is planned first, as a run of
 * its own: a plan changes no resource the stack declares, so whatever fails
 * there, such as a missing permission, is proven to have deployed nothing. It
 * is not free of writes: it takes and drops Alchemy's state lease, and
 * corrects the state bucket's own settings if they drifted. Until the
 * deploy's outcome is known, a run that ends leaves the lock in doubt.
 */
export const applyAsWriter = Effect.fn("WorkspaceRelease.applyAsWriter")(
  function* (request: Omit<StackApplyRequest, "writer">) {
    const { writer, applyInFlight, tookOver, settling } =
      yield* HeldReleaseWriter;
    const platform = yield* ReleaseServiceApply;
    const run = (action: StackApplyRequest["action"]) =>
      platform.apply({ ...request, action, writer: writer.token });
    yield* settling === null
      ? run("plan")
      : run("plan").pipe(
          Effect.retry({
            times: rollbackPlanRetries,
            schedule: Schedule.spaced(settling.spacing),
          })
        );
    if (request.action === "plan") {
      return;
    }
    const doubtBefore = yield* Ref.getAndSet(applyInFlight, true);
    const exit = yield* Effect.exit(run("deploy"));
    if (Exit.isSuccess(exit)) {
      if (request.scope !== "absence" && !tookOver) {
        yield* Ref.set(applyInFlight, false);
      }
    } else if (
      exit.cause.reasons.every(
        (reason) =>
          reason._tag === "Fail" && reason.error.outcome === "not-started"
      )
    ) {
      yield* Ref.set(applyInFlight, doubtBefore);
    }
    return yield* exit;
  }
);

/**
 * Break-glass: clear a lock whose holder an operator has confirmed stopped
 * (its CI run or process ended). It refuses unless `fingerprint` names the
 * held lock and no release-owned service is rolling out. Returns the
 * cleared lock.
 *
 * Residual risk: writes the old holder sent before it stopped (a lost
 * response, a frozen process) can still land after the unlock and over a
 * newer decision. Cloud Run accepts a service write without an etag; the
 * old holder's Alchemy state writes and its writes to foundation resources
 * (queues, schedules, buckets, IAM, monitoring) are not fenced by the lock
 * either. Neither the quiet-readback check, the operator's confirmation
 * that the holder stopped, nor any later check can rule that out. Hosted
 * workflows keep this rare by running each stage under a concurrency group
 * that never cancels a run in progress.
 */
export const unlockReleaseWriter = Effect.fn(
  "WorkspaceRelease.unlockReleaseWriter"
)(function* (config: WorkspaceStackConfig, fingerprint: string) {
  yield* refusePreview(config);
  const store = yield* ReleaseRecordStore;
  const current = yield* store.read;
  const held = current.record.writer;
  if (held === null || writerFingerprint(held.holderDigest) !== fingerprint) {
    return yield* new ReleaseWriterNotHeld({
      fingerprint,
      heldFingerprint: heldFingerprint(current.record),
    });
  }
  yield* requireQuietReleaseServices;
  yield* store.write({ ...current.record, writer: null }, current.version);
  return describeLock(held);
});

/** A lock as an operator sees it: the fingerprint, never the digest. */
export const describeLock = ({ holderDigest, ...lock }: ReleaseWriterLock) => ({
  ...lock,
  holder: writerFingerprint(holderDigest),
});

/** The stored record as `status` prints it. */
export const describeStoredRecord = ({
  record,
  version,
}: StoredReleaseRecord) => ({
  version,
  record: {
    ...record,
    writer: record.writer === null ? null : describeLock(record.writer),
  },
});

/**
 * Check a stack run against the lock before Alchemy touches state: a stage
 * that serves releases needs the token of the lock the record holds. Preview
 * declares no release-owned services and stays lock-free (#1455). Returns
 * the record read under the lock with that lock, or null for preview.
 */
export const requireStackWriter = Effect.fn(
  "WorkspaceRelease.requireStackWriter"
)(function* (
  config: WorkspaceStackConfig,
  token: Option.Option<Redacted.Redacted<string>>
) {
  if (config.stage === "preview") {
    return null;
  }
  if (Option.isNone(token)) {
    return yield* new ReleaseWriterRequired();
  }
  const { record } = yield* (yield* ReleaseRecordStore).read;
  const lock = record.writer;
  if (lock === null || !holds(record, writerDigestOf(token.value))) {
    return yield* new ReleaseWriterLost({
      heldFingerprint: heldFingerprint(record),
    });
  }
  return { record, lock };
});

/**
 * The mode the lock grants a stack run. `deploy`, `plan` and `destroy` run
 * unfenced; `deploy` and `plan` declare the current record and refuse a generation fence (an inherited one would
 * apply a stale intent) and a pending traffic change (`recover` owns it).
 * `deliver`, `restore` and `recover` declare only the record at their
 * fenced generation.
 */
export const requireStackMode = Effect.fn("WorkspaceRelease.requireStackMode")(
  function* (
    { record, lock }: { record: ReleaseRecord; lock: ReleaseWriterLock },
    generation: number | null
  ) {
    const plain =
      lock.operation === "foundation" ||
      lock.operation === "deploy" ||
      lock.operation === "plan" ||
      lock.operation === "destroy";
    if (plain === (generation !== null)) {
      return yield* new ReleaseWriterModeMismatch({
        operation: lock.operation,
        generation,
      });
    }
    if (plain && record.pendingApply !== null) {
      return yield* new ReleaseApplyPending({
        releaseId: record.pendingApply.target.releaseId,
      });
    }
  }
);
