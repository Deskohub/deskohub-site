import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Runtime from "effect/Runtime";
import * as Schedule from "effect/Schedule";
import type {
  ImageDigest,
  WorkspaceStackConfig,
  WorkspaceWorkload,
} from "../config/stack-config";
import {
  liveTemplateOf,
  type ObservedService,
  type ReadbackDrift,
  serviceReadbackDrift,
  trafficReadback,
} from "../readback";
import {
  apiTemplateSpecFingerprint,
  declaredApiTemplate,
  releaseTrafficTag,
} from "../resources/service-declarations";
import {
  observeReleaseServices,
  requireRecordCoversLiveService,
} from "./live-release-services";
import {
  pinReleaseImages,
  unpinStaleReleaseImages,
} from "./release-image-pins";
import {
  ReleaseServiceReadback,
  type StackApplyRequest,
} from "./release-platform";
import {
  CandidateNotVerified,
  confirmPromotion,
  promote,
  type ReleaseWorker,
  refreshTemplate,
  releaseApplyPending,
  restore,
  type StageInput,
  StaleReleaseGeneration,
  settleApply,
  stage,
  type TrafficReadback,
  withdraw,
} from "./release-reconciler";
import type {
  GitSha,
  ReleaseDeployment,
  ReleaseId,
  ReleaseOperation,
  ReleaseRecord,
  VerifiedDeployment,
} from "./release-record";
import { emptyReleaseRecord, isUnverifiedPromotion } from "./release-record";
import { ReleaseRecordStore } from "./release-record-store";
import {
  applyAsWriter,
  clearReleaseRecoveryNeeded,
  markReleaseRecoveryNeeded,
  readHeldReleaseRecord,
  refusePreview,
  releaseLockedBy,
  runLockedReleaseStep,
  trafficChangeRecorded,
  withReleaseWriter,
} from "./release-writer";

/**
 * A release-owned service no longer matches its fixed contract (ingress,
 * invoker IAM, worker URL). Traffic is not settled over it.
 */
export class ReleaseServiceDrift extends Data.TaggedError(
  "ReleaseServiceDrift"
)<{
  readonly drift: ReadonlyArray<ReadbackDrift>;
}> {
  override get message() {
    const drift = this.drift.map(
      ({ workload, field, expected, observed }) =>
        `${workload} ${field} is ${observed}, expected ${expected}`
    );
    return `Live services differ from what the stack declares (${drift.join("; ")}). The traffic change stays pending. Correct the difference, then run "bun run release recover".`;
  }
}

/**
 * How long readback may lag an apply: Cloud Run reports a new revision's
 * readiness and traffic only after its rollout finishes.
 */
export interface ReleaseReadbackPolicy {
  readonly attempts: number;
  readonly spacing: Duration.Duration;
}

export const defaultReleaseReadbackPolicy: ReleaseReadbackPolicy = {
  attempts: 30,
  spacing: Duration.seconds(10),
};

/**
 * How long to sit out an outage: about five minutes. The workflow's steps
 * allow for more.
 */
export const outageSchedule = (
  policy: ReleaseReadbackPolicy = defaultReleaseReadbackPolicy
) =>
  Schedule.spaced(policy.spacing).pipe(
    Schedule.upTo({
      duration: Duration.minutes(5),
      times: Math.max(0, policy.attempts - 1),
    })
  );

const retryWhile = <E extends { readonly _tag: string }>(
  policy: ReleaseReadbackPolicy,
  tag: E["_tag"]
) => ({
  while: (error: E) => error._tag === tag,
  times: Math.max(0, policy.attempts - 1),
  schedule: Schedule.spaced(policy.spacing),
});

/** The release now serving all untagged traffic. */
export interface ServingRelease {
  readonly releaseId: ReleaseId;
  readonly generation: number;
  readonly revision: string;
  readonly imageDigest: ImageDigest;
}

const servingReleaseOf = (record: ReleaseRecord): ServingRelease | null => {
  const serving = isUnverifiedPromotion(record.pendingApply)
    ? (record.pendingApply?.target ?? null)
    : record.active;
  return serving === null
    ? null
    : {
        releaseId: serving.releaseId,
        generation: record.generation,
        revision: serving.revision,
        imageDigest: serving.imageDigest,
      };
};

/**
 * The record the service apply declares from, read under its generation
 * fence. A run that staged or promoted at one generation can never apply a
 * record another run has since moved on.
 *
 * The fence alone does not stop an older apply from landing late: a Cloud
 * Run write carries no etag, so a request accepted after a newer decision
 * (a lost response, a frozen process) still changes the service. The
 * writer lock closes that window while it is held. The break-glass
 * `unlock` reopens it: if the old executor is in fact still alive, or a
 * write it sent is still in flight, that write can land over a newer
 * decision, and no check before or after an apply can prevent it. The same
 * holds for the old holder's other in-flight writes: its Alchemy state
 * writes and its foundation resource writes can land after the unlock too.
 * A hosted workflow therefore runs every release command of a stage in one
 * non-cancelling concurrency group per stage, so a run is never cancelled
 * mid-apply and no second run starts beside it.
 */
export const readFencedReleaseRecord = Effect.fn(
  "WorkspaceRelease.readFencedReleaseRecord"
)(function* (expectedGeneration: number) {
  const store = yield* ReleaseRecordStore;
  const { record } = yield* store.read;
  if (record.generation !== expectedGeneration) {
    return yield* new StaleReleaseGeneration({
      expectedGeneration,
      currentGeneration: record.generation,
    });
  }
  return record;
});

const unavailableTraffic: TrafficReadback = {
  servingRevision: null,
  servingImageDigest: null,
  trafficGeneration: null,
};

/**
 * A service's drift from its fixed contract. A service that does not exist
 * yet has no contract to drift from, and one still rolling out may not
 * report its URL yet: traffic readback reports either as not serving, so
 * settlement retries until the rollout shows it. Ingress and invoker IAM
 * are checked on every observation.
 */
const contractDrift = (
  config: WorkspaceStackConfig,
  service: ObservedService | null
): ReadonlyArray<ReadbackDrift> => {
  if (service === null) {
    return [];
  }
  const settled =
    !service.reconciling &&
    service.terminalConditionState === "CONDITION_SUCCEEDED";
  return serviceReadbackDrift(config, service).filter(
    (drift) => settled || drift.field !== "url"
  );
};

/**
 * The traffic of every release-owned service as Cloud Run reports it now.
 * Contract drift fails, so nothing is settled over it.
 */
const readReleaseTraffic = Effect.fn("WorkspaceRelease.readReleaseTraffic")(
  function* (
    config: WorkspaceStackConfig,
    { withoutWebhooks }: ReleaseApplyOptions
  ) {
    const observed = yield* observeReleaseServices;
    const drift = observed.flatMap(({ service }) =>
      contractDrift(config, service)
    );
    if (drift.length > 0) {
      return yield* new ReleaseServiceDrift({ drift });
    }
    const readbackOf = (workload: WorkspaceWorkload) => {
      const service =
        observed.find((entry) => entry.workload === workload)?.service ?? null;
      return service === null ? unavailableTraffic : trafficReadback(service);
    };
    const privateWorkers = {
      "tasks-worker": readbackOf("tasks-worker"),
      "scheduler-worker": readbackOf("scheduler-worker"),
    } satisfies Record<Exclude<ReleaseWorker, "webhooks">, TrafficReadback>;
    // An apply that removes the webhooks service settles only once it is
    // gone; one that declares it settles once it runs the target image.
    const webhooksGone =
      withoutWebhooks &&
      observed.every(
        ({ workload, service }) => workload !== "webhooks" || service === null
      );
    const workers: Partial<Record<ReleaseWorker, TrafficReadback>> =
      webhooksGone
        ? privateWorkers
        : {
            ...privateWorkers,
            webhooks: withoutWebhooks
              ? unavailableTraffic
              : readbackOf("webhooks"),
          };
    return { readback: readbackOf("api"), workers };
  }
);

/**
 * Read every release-owned service back and settle the pending traffic
 * change from what the API service actually serves.
 */
const settleFromReadback = Effect.fn("WorkspaceRelease.settleFromReadback")(
  function* (
    config: WorkspaceStackConfig,
    expectedGeneration: number,
    options: ReleaseApplyOptions
  ) {
    const traffic = yield* readReleaseTraffic(config, options);
    const now = yield* DateTime.now;
    return yield* runLockedReleaseStep((record) =>
      settleApply(record, { expectedGeneration, ...traffic, now }).pipe(
        Effect.map((next) => ({ record: next, result: next }))
      )
    );
  }
);

/** How a release apply treats the webhooks service. */
interface ReleaseApplyOptions {
  /** Remove it, as the baseline a restore returns to served without it. */
  readonly withoutWebhooks: boolean;
}

/**
 * Apply the record persisted at `generation`, then settle its pending
 * traffic change once readback shows the target serving. Readback that
 * never converges leaves the intent pending for `recoverRelease`.
 */
const applyAndSettle = Effect.fn("WorkspaceRelease.applyAndSettle")(function* (
  config: WorkspaceStackConfig,
  generation: number,
  policy: ReleaseReadbackPolicy,
  options: ReleaseApplyOptions = { withoutWebhooks: false }
) {
  yield* requireDeclarableTemplate(config);
  yield* applyWithPinnedImages({
    action: "deploy",
    generation,
    withoutWebhooks: options.withoutWebhooks,
  });
  const settled = yield* settleFromReadback(config, generation, options).pipe(
    Effect.retry(retryWhile(policy, "ReleaseApplyNotObserved"))
  );
  const serving = servingReleaseOf(settled);
  if (serving === null) {
    return yield* Effect.die("A settled release record has no active release");
  }
  if (isUnverifiedPromotion(settled.pendingApply)) {
    yield* Effect.logInfo(
      `${serving.releaseId} serves, unverified. Releases stay refused until its checks pass and "bun run release confirm --release-id ${serving.releaseId}" records it, or until it is rolled back.`
    );
  }
  yield* unpinStaleReleaseImages();
  return serving;
});

/**
 * Apply as the writer once every image the stored record may still run is
 * pinned against registry cleanup. A plan runs nothing and an absence
 * apply runs no image, so neither pins.
 */
const applyWithPinnedImages = (request: Omit<StackApplyRequest, "writer">) =>
  (request.action === "deploy" && request.scope !== "absence"
    ? readHeldReleaseRecord.pipe(Effect.flatMap(pinReleaseImages))
    : Effect.void
  ).pipe(Effect.andThen(applyAsWriter(request)));

/**
 * A locked step that may decide a traffic change. It pins the images of
 * the record it decided before writing it, so a target whose image is gone
 * fails with the record unchanged instead of leaving an intent no apply
 * can run.
 */
const runPinnedReleaseStep = <A, E, R>(
  step: (
    record: ReleaseRecord
  ) => Effect.Effect<
    { readonly record: ReleaseRecord; readonly result: A },
    E,
    R
  >
) =>
  runLockedReleaseStep((record) =>
    step(record).pipe(
      Effect.tap(({ record: next }) =>
        next.pendingApply === null ? Effect.void : pinReleaseImages(next)
      )
    )
  );

/**
 * Decide a traffic change, apply it and settle it. When a promotion's apply
 * is proven never to have started, the decision is taken back, so it does
 * not block the next release: the release that already served still does. If
 * the promotion replaced another pending change, that one is pending again.
 *
 * A restore always stays pending. It was decided because the release that
 * serves is not wanted, and an apply that never started leaves exactly that
 * release live. Taking the decision back would make it the next release's
 * rollback target.
 */
const decideAndApply = <E, R>(
  config: WorkspaceStackConfig,
  policy: ReleaseReadbackPolicy,
  decide: (record: ReleaseRecord) => Effect.Effect<ReleaseRecord, E, R>,
  options?: ReleaseApplyOptions
) =>
  Effect.gen(function* () {
    const { replaced, generation, promotes } = yield* runPinnedReleaseStep(
      (record) =>
        decide(record).pipe(
          Effect.map((next) => ({
            record: next,
            result: {
              replaced: record,
              generation: next.generation,
              promotes: next.pendingApply?.operation === "promote",
            },
          }))
        )
    );
    yield* trafficChangeRecorded;
    return yield* applyAndSettle(config, generation, policy, options).pipe(
      Effect.tapError((error) =>
        error._tag === "ReleaseServiceApplyFailed" &&
        error.outcome === "not-started" &&
        promotes
          ? runLockedReleaseStep((record) =>
              withdraw(record, {
                expectedGeneration: generation,
                replaced,
              }).pipe(
                Effect.map((next) => ({ record: next, result: undefined }))
              )
            ).pipe(
              // The apply's own failure is the one to report. A decision that
              // stays pending is refused by name on the next run.
              Effect.catch((failure) =>
                Effect.logWarning(
                  `The unapplied traffic change stays pending: ${failure.message}`
                )
              )
            )
          : Effect.void
      )
    );
  });

/** The API service's live template as Cloud Run reports it now. */
const readLiveTemplate = Effect.gen(function* () {
  const readback = yield* ReleaseServiceReadback;
  return liveTemplateOf(yield* readback.service("api"));
});

/**
 * The record would re-declare a revision name Cloud Run already has from a
 * different spec (a config change since it was created), or one it has off
 * the live template, whose spec readback cannot show (`liveSpecFingerprint`
 * null). Cloud Run never re-creates a revision name with another spec, so
 * nothing is applied: `restore` (or `deploy` when nothing is pending)
 * decides a fresh template name first.
 */
export class ReleaseTemplateSpecChanged extends Data.TaggedError(
  "ReleaseTemplateSpecChanged"
)<{
  readonly revision: string;
  readonly liveSpecFingerprint: string | null;
  readonly declaredSpecFingerprint: string;
}> {
  override get message() {
    return `Cloud Run may already have revision ${this.revision} with other settings, and a revision name cannot be reused, so nothing was applied. Run "bun run release restore" to decide a new name, or "bun run release deploy" when no traffic change is pending.`;
  }
}

/**
 * Refuse a fenced apply whose template would be declared from a spec other
 * than the one its name stands for: a minted name decided for an older
 * spec, landed or not, the live revision's name from another spec, or a
 * name Cloud Run has a revision for off the live template (an apply landed
 * it and a later rollout displaced it), whose spec is unknown. Only a name
 * Cloud Run has no revision for, or the live template's from the current
 * spec, is safe to declare. The intent stays pending for an explicit
 * `restore`.
 */
const requireDeclarableTemplate = Effect.fn(
  "WorkspaceRelease.requireDeclarableTemplate"
)(function* (config: WorkspaceStackConfig) {
  const { record } = yield* (yield* ReleaseRecordStore).read;
  const declared = declaredApiTemplate(record);
  if (declared === null) {
    return;
  }
  const declaredSpecFingerprint = apiTemplateSpecFingerprint(
    config,
    declared.imageDigest
  );
  const live = yield* readLiveTemplate;
  // Not being the live template proves nothing: look the name up.
  const created =
    live?.revision === declared.revision ||
    (yield* (yield* ReleaseServiceReadback).revision(declared.revision)) !==
      null;
  const liveSpecFingerprint =
    live?.revision === declared.revision ? live.specFingerprint : null;
  // The name must stand for the current spec both in the record (the spec
  // it was minted for) and on Cloud Run (the spec it was created with).
  const mintedForOtherSpec =
    declared.specFingerprint !== null &&
    declared.specFingerprint !== declaredSpecFingerprint;
  const createdFromOtherSpec =
    created && liveSpecFingerprint !== declaredSpecFingerprint;
  if (mintedForOtherSpec || createdFromOtherSpec) {
    return yield* new ReleaseTemplateSpecChanged({
      revision: declared.revision,
      liveSpecFingerprint,
      declaredSpecFingerprint,
    });
  }
});

/**
 * The API service still sends all traffic to the active release, and the
 * candidate is reachable only through its zero-percent tag.
 */
const holdsCandidateAtZero = (
  api: ObservedService | null,
  active: VerifiedDeployment,
  candidate: ReleaseDeployment
) => {
  if (api === null) {
    return false;
  }
  const serving = trafficReadback(api);
  return (
    serving.servingRevision === active.revision &&
    serving.servingImageDigest === active.imageDigest &&
    api.traffic.some(
      (entry) =>
        entry.revision === candidate.revision &&
        entry.percent === 0 &&
        entry.tag === releaseTrafficTag(candidate.releaseId)
    )
  );
};

/**
 * Wait until the staged candidate revision is ready, read its digest, and
 * confirm the active release still serves everything while the candidate
 * holds no traffic.
 */
const observeCandidate = Effect.fn("WorkspaceRelease.observeCandidate")(
  function* (
    candidate: ReleaseDeployment,
    active: VerifiedDeployment,
    _policy: ReleaseReadbackPolicy
  ) {
    const readback = yield* ReleaseServiceReadback;
    const observed = yield* readback.revision(candidate.revision);
    const api = yield* readback.service("api");
    if (
      observed === null ||
      !observed.ready ||
      observed.imageDigest !== candidate.imageDigest ||
      !holdsCandidateAtZero(api, active, candidate)
    ) {
      return yield* new CandidateNotVerified({
        releaseId: candidate.releaseId,
      });
    }
    return { revision: observed.revision, imageDigest: observed.imageDigest };
  },
  (effect, _candidate, _active, policy) =>
    effect.pipe(Effect.retry(retryWhile(policy, "CandidateNotVerified")))
);

export interface DeliverReleaseInput {
  readonly sha: GitSha;
  readonly imageDigest: ImageDigest;
}

/**
 * The release a restore would return to has no Cloud Run revision any more,
 * so no apply could ever send it traffic.
 */
export class ReleaseRevisionGone extends Data.TaggedError(
  "ReleaseRevisionGone"
)<{
  readonly releaseId: ReleaseId;
  readonly revision: string;
}> {
  override get message() {
    return `Cloud Run no longer has revision ${this.revision}, so traffic cannot return to ${this.releaseId}. Traffic was not moved. Restore another release that "bun run release status" lists, or follow "The last good release cannot serve" in the verify-production-deploy-rollback skill.`;
  }
}

/**
 * Refuse a restore whose target revision Cloud Run says is gone, before it
 * is recorded: the traffic change could never finish. A read that fails
 * proves nothing, so it never stops a rollback.
 */
const requireRevisionExists = Effect.fn(
  "WorkspaceRelease.requireRevisionExists"
)(function* ({
  releaseId,
  revision,
}: Pick<ReleaseDeployment, "releaseId" | "revision">) {
  const readback = yield* ReleaseServiceReadback;
  const gone = yield* readback.revision(revision).pipe(
    Effect.map((observed) => observed === null),
    Effect.catch((error) =>
      Effect.logWarning(
        `Could not check that revision ${revision} still exists, so the restore goes on: ${error.message}`
      ).pipe(Effect.as(false))
    )
  );
  if (gone) {
    return yield* new ReleaseRevisionGone({ releaseId, revision });
  }
});

/**
 * Ship one digest-pinned build: stage it, materialize it as a zero-traffic
 * revision, verify that revision's digest, promote, apply, and settle from
 * readback. Every step after staging is fenced by the generation the step
 * before it wrote. A first release whose promotion never settled is
 * replaced by this build, staged and promoted in one step. The build ends up
 * serving unverified: `confirmRelease` makes it the release to return to.
 */
const deliver = Effect.fn("WorkspaceRelease.deliver")(function* (
  config: WorkspaceStackConfig,
  input: DeliverReleaseInput,
  policy: ReleaseReadbackPolicy
) {
  const liveTemplate = yield* readLiveTemplate;
  const now = yield* DateTime.now;
  const staged = yield* runPinnedReleaseStep((record) =>
    // The lost-record guard reads the very version this step replaces.
    requireRecordCoversLiveService(record).pipe(
      Effect.andThen(
        stage(record, {
          expectedGeneration: record.generation,
          sha: input.sha,
          imageDigest: input.imageDigest,
          origin: "cloud-run",
          liveTemplate,
          now,
        } satisfies StageInput)
      ),
      Effect.map(({ releaseId, promoted, record: next }) => ({
        record: next,
        result: {
          releaseId,
          promoted,
          generation: next.generation,
          candidate: next.candidate,
          active: next.active,
        },
      }))
    )
  );
  if (staged.promoted) {
    return yield* applyAndSettle(config, staged.generation, policy);
  }
  const { candidate, active } = staged;
  if (candidate === null) {
    return yield* Effect.die("A staged release record has no candidate");
  }
  // The very first release has no service yet: promotion creates it.
  const candidateReadback =
    active === null
      ? null
      : yield* applyWithPinnedImages({
          action: "deploy",
          generation: staged.generation,
        }).pipe(Effect.andThen(observeCandidate(candidate, active, policy)));
  const promotedAt = yield* DateTime.now;
  return yield* decideAndApply(config, policy, (record) =>
    promote(record, {
      expectedGeneration: staged.generation,
      releaseId: staged.releaseId,
      now: promotedAt,
      candidateReadback,
    })
  );
});

/** Deliver one build as the stage's only writer. */
export const deliverRelease = Effect.fn("WorkspaceRelease.deliver")(function* (
  config: WorkspaceStackConfig,
  input: DeliverReleaseInput,
  policy: ReleaseReadbackPolicy = defaultReleaseReadbackPolicy
) {
  return yield* deliver(config, input, policy).pipe(
    withReleaseWriter(config, "deliver")
  );
});

export interface RestoreReleaseInput {
  readonly releaseId: ReleaseId;
  /** The generation the operator saw; a newer decision refuses the restore. */
  readonly expectedGeneration: number;
}

/**
 * Move traffic back to the previous verified release, one still in its
 * compatible window, or the active release, and settle it from readback.
 * It supersedes a traffic change an earlier apply left pending.
 */
export const restoreRelease = Effect.fn("WorkspaceRelease.restore")(function* (
  config: WorkspaceStackConfig,
  input: RestoreReleaseInput,
  policy: ReleaseReadbackPolicy = defaultReleaseReadbackPolicy
) {
  return yield* Effect.gen(function* () {
    const now = yield* DateTime.now;
    const liveTemplate = yield* readLiveTemplate;
    return yield* decideAndApply(config, policy, (record) =>
      restore(record, {
        ...input,
        now,
        liveTemplate,
        specFingerprintOf: (imageDigest) =>
          apiTemplateSpecFingerprint(config, imageDigest),
      }).pipe(
        Effect.tap(({ pendingApply }) =>
          requireRevisionExists(pendingApply.target)
        )
      )
    );
  }).pipe(withReleaseWriter(config, "restore"));
});

/**
 * A release passed its checks, but that could not be recorded, or it is
 * unknown whether it was: Google Cloud stayed unreachable, or another run
 * holds the release lock. Nothing was rolled back, and whether the release
 * still serves is not known.
 */
export class ReleaseCheckResultUnrecorded extends Data.TaggedError(
  "ReleaseCheckResultUnrecorded"
)<{
  readonly releaseId: ReleaseId;
  readonly reason: string;
}> {
  override get message() {
    return `Could not record that ${this.releaseId} passed its checks. ${this.reason} Nothing was rolled back, and whether it still serves was not established. While it serves unrecorded, later releases refuse to start. Once the cause is gone, run "bun run release confirm --release-id ${this.releaseId}" again: repeating it is safe, and it shows whether the release still serves. Then follow "Passed, but not recorded" in the verify-production-deploy-rollback skill.`;
  }
}

/**
 * The exit code of `confirm` when the release it names is live no longer.
 * The production workflow returns both providers to the baseline on it.
 */
export const releaseNoLongerServesExitCode = 3;

/**
 * Cloud Run answered, and it does not serve the release that passed its
 * checks, or the record names another one: something else changed production.
 */
export class ReleaseNoLongerServes extends Data.TaggedError(
  "ReleaseNoLongerServes"
)<{
  readonly releaseId: ReleaseId;
  readonly reason: string;
}> {
  override readonly [Runtime.errorExitCode] = releaseNoLongerServesExitCode;
  override get message() {
    return `${this.releaseId} passed its checks but is no longer the live release, so it was not recorded as good. ${this.reason}`;
  }
}

/**
 * Record that a promoted release passed its checks, which makes it the
 * release a later rollback returns to. The caller has run the checks; this
 * proves that the release still serves.
 *
 * It applies nothing, so it takes no writer lock: a compare-and-set on the
 * version it read keeps every writer out, and a run killed here leaves the
 * record either unverified or confirmed.
 *
 * Whatever may pass, such as an outage, lagging readback or another run's
 * lock, is tried again for a few minutes. After that the last answer decides
 * between two failures, which differ in what the caller must do: `ReleaseCheckResultUnrecorded` rolls
 * nothing back, `ReleaseNoLongerServes` says that it is not live any more.
 */
export const confirmRelease = Effect.fn("WorkspaceRelease.confirmRelease")(
  function* (
    config: WorkspaceStackConfig,
    releaseId: ReleaseId,
    policy: ReleaseReadbackPolicy = defaultReleaseReadbackPolicy
  ) {
    yield* refusePreview(config);
    const store = yield* ReleaseRecordStore;
    const confirmed = yield* Effect.gen(function* () {
      const { record, version } = yield* store.read;
      if (record.writer !== null) {
        return yield* releaseLockedBy(record.writer);
      }
      const traffic = yield* readReleaseTraffic(config, {
        withoutWebhooks: false,
      });
      const next = yield* confirmPromotion(record, {
        releaseId,
        ...traffic,
        now: yield* DateTime.now,
      });
      if (next !== record) {
        yield* store.write(next, version);
      }
      return next;
    }).pipe(
      Effect.retry({
        while: (error) => error._tag !== "ReleaseNotUnverified",
        schedule: outageSchedule(policy),
      }),
      Effect.mapError((error) => {
        const failure = { releaseId, reason: error.message };
        return error._tag === "ReleaseNotUnverified" ||
          error._tag === "ReleaseApplyNotObserved"
          ? new ReleaseNoLongerServes(failure)
          : new ReleaseCheckResultUnrecorded(failure);
      })
    );
    return servingReleaseOf(confirmed);
  }
);

/**
 * Finish a traffic change an earlier run persisted but did not settle:
 * re-apply the same generation (apply is idempotent) and settle from
 * readback. A promotion it finishes serves unverified, because its checks
 * may never have run. Returns null when nothing is pending.
 */
export const recoverRelease = Effect.fn("WorkspaceRelease.recover")(function* (
  config: WorkspaceStackConfig,
  policy: ReleaseReadbackPolicy = defaultReleaseReadbackPolicy
) {
  return yield* Effect.gen(function* () {
    const { record } = yield* (yield* ReleaseRecordStore).read;
    if (record.pendingApply === null) {
      // "Nothing pending" from a lost record would hide the loss.
      yield* requireRecordCoversLiveService(record);
      return null;
    }
    return yield* applyAndSettle(config, record.generation, policy);
  }).pipe(withReleaseWriter(config, "recover"));
});

/**
 * The current record with the API template a plain deploy decides from
 * what Cloud Run runs now (`refreshTemplate`).
 */
const refreshedPlainRunRecord = Effect.fn(
  "WorkspaceRelease.refreshedPlainRunRecord"
)(function* (config: WorkspaceStackConfig, record: ReleaseRecord) {
  const liveTemplate = yield* readLiveTemplate;
  return yield* refreshTemplate(record, {
    expectedGeneration: record.generation,
    liveTemplate,
    specFingerprintOf: (imageDigest) =>
      apiTemplateSpecFingerprint(config, imageDigest),
  });
});

/**
 * The record a stack run under `operation` declares the release-owned
 * services from. `deploy` persists its template decision before it runs,
 * so it and every fenced run declare the stored record; `plan` declares
 * the decision the following `deploy` would persist, without persisting
 * it, so a plan previews the template that deploy declares.
 */
export const stackRunRecord = (
  config: WorkspaceStackConfig,
  record: ReleaseRecord,
  operation: ReleaseOperation
) =>
  operation === "plan"
    ? refreshedPlainRunRecord(config, record)
    : Effect.succeed(record);

/**
 * Run the whole stack outside a release, such as an infrastructure change,
 * as the stage's only writer: `deploy` applies it and `plan` previews it.
 * It declares the current record, so a pending traffic change must be
 * recovered or restored first. Before a deploy runs, its own step decides
 * the API template (`refreshTemplate`): it drops a candidate a failed
 * delivery left staged, and a failed or outdated template gets a fresh
 * revision name, so a config change never re-declares an existing revision
 * name with another spec.
 */
export const runStack = Effect.fn("WorkspaceRelease.runStack")(function* (
  config: WorkspaceStackConfig,
  action: Extract<ReleaseOperation, "deploy" | "plan">
) {
  return yield* Effect.gen(function* () {
    const { record } = yield* (yield* ReleaseRecordStore).read;
    if (record.pendingApply !== null) {
      return yield* releaseApplyPending(record.pendingApply);
    }
    if (action === "deploy") {
      yield* runLockedReleaseStep((current) =>
        refreshedPlainRunRecord(config, current).pipe(
          Effect.map((next) => ({ record: next, result: next }))
        )
      );
    }
    yield* applyWithPinnedImages({ action, generation: null });
    if (action === "deploy") {
      yield* unpinStaleReleaseImages();
    }
  }).pipe(withReleaseWriter(config, action));
});

export class CoordinatedReleaseState extends Data.TaggedError(
  "CoordinatedReleaseState"
)<{ readonly reason: string }> {
  override get message() {
    return this.reason;
  }
}

/**
 * The live services are exactly the ones the record's active release
 * serves from, settled and with its traffic; none exist when no release is
 * active. A stack from before the webhooks service serves without it.
 */
const servesActiveRelease = (
  record: ReleaseRecord,
  observed: Effect.Success<typeof observeReleaseServices>
) =>
  observed.every(({ workload, service }) => {
    const { active } = record;
    if (active === null || service === null) {
      return service === null && (active === null || workload === "webhooks");
    }
    const traffic = trafficReadback(service);
    return (
      !service.reconciling &&
      service.terminalConditionState === "CONDITION_SUCCEEDED" &&
      traffic.servingImageDigest === active.imageDigest &&
      (workload !== "api" ||
        (traffic.servingRevision === active.revision &&
          traffic.trafficGeneration === record.trafficGeneration))
    );
  });

export const releaseBaseline = Effect.gen(function* () {
  const store = yield* ReleaseRecordStore;
  const { record, version } = yield* store.read;
  const observed = yield* observeReleaseServices;
  const after = yield* store.read;
  if (record.writer !== null) {
    return yield* releaseLockedBy(record.writer);
  }
  if (record.pendingApply !== null) {
    return yield* releaseApplyPending(record.pendingApply);
  }
  if (version !== after.version) {
    return yield* new CoordinatedReleaseState({
      reason:
        "Another run changed the release record while its baseline was read. Nothing was changed. Try again once that run has ended.",
    });
  }
  const active = servingReleaseOf(record);
  const readback = observed.map(({ workload, service }) => ({
    workload,
    traffic: service === null ? null : trafficReadback(service),
  }));
  // A stack from before the webhooks service serves without it; the next
  // cutover creates it, and a restore to this baseline removes it again.
  const webhooksPresent = observed.some(
    ({ workload, service }) => workload === "webhooks" && service !== null
  );
  if (!servesActiveRelease(record, observed)) {
    return yield* new CoordinatedReleaseState({
      reason: `Cloud Run does not serve what the release record says (${active?.releaseId ?? "no release"}), so there is no safe rollback target. Nothing was changed. Compare the live services with the record "bun run release status" prints.`,
    });
  }
  return {
    generation: record.generation,
    active,
    webhooksPresent,
    readback,
  };
});

/**
 * Apply the foundation as the writer. A release runs it before its image
 * is built and pushed, so it pins the active and previous images first:
 * the first release with pins protects the existing rollback target before
 * its own push can push that target out of retention.
 */
export const applyReleaseFoundation = (config: WorkspaceStackConfig) =>
  applyWithPinnedImages({
    action: "deploy",
    generation: null,
    scope: "foundation",
  }).pipe(
    Effect.andThen(unpinStaleReleaseImages()),
    withReleaseWriter(config, "foundation")
  );

export const stageRelease = Effect.fn("WorkspaceRelease.stageRelease")(
  function* (
    config: WorkspaceStackConfig,
    input: DeliverReleaseInput & { readonly expectedGeneration: number },
    policy = defaultReleaseReadbackPolicy
  ) {
    const liveTemplate = yield* readLiveTemplate;
    const now = yield* DateTime.now;
    const next = yield* runPinnedReleaseStep(
      Effect.fn("WorkspaceRelease.stageRecord")(function* (
        record: ReleaseRecord
      ) {
        if (record.pendingApply !== null) {
          return yield* releaseApplyPending(record.pendingApply);
        }
        const staged = yield* stage(record, {
          ...input,
          origin: "cloud-run",
          liveTemplate,
          now,
        });
        return { record: staged.record, result: staged.record };
      })
    );
    const candidate = next.candidate;
    if (candidate === null) {
      return yield* Effect.die("Staged release has no candidate");
    }
    let candidateUrl: string | null = null;
    if (next.active !== null) {
      yield* requireDeclarableTemplate(config);
      yield* applyWithPinnedImages({
        action: "deploy",
        generation: next.generation,
        scope: "candidate",
      });
      yield* observeCandidate(candidate, next.active, policy);
      const api = yield* (yield* ReleaseServiceReadback).service("api");
      const route = api?.traffic.find(
        ({ revision, percent, tag }) =>
          revision === candidate.revision &&
          percent === 0 &&
          tag === releaseTrafficTag(candidate.releaseId)
      );
      candidateUrl = route?.uri ?? null;
      if (
        candidateUrl === null ||
        !holdsCandidateAtZero(api, next.active, candidate)
      ) {
        return yield* new CandidateNotVerified({
          releaseId: candidate.releaseId,
        });
      }
    }
    return {
      releaseId: candidate.releaseId,
      generation: next.generation,
      candidateUrl,
    };
  },
  (effect, config) => effect.pipe(withReleaseWriter(config, "stage"))
);

export const promoteRelease = Effect.fn("WorkspaceRelease.promoteRelease")(
  function* (
    config: WorkspaceStackConfig,
    input: RestoreReleaseInput,
    policy = defaultReleaseReadbackPolicy
  ) {
    const record = yield* readFencedReleaseRecord(input.expectedGeneration);
    const candidateReadback =
      record.active !== null && record.candidate?.releaseId === input.releaseId
        ? yield* observeCandidate(record.candidate, record.active, policy)
        : null;
    const now = yield* DateTime.now;
    return yield* decideAndApply(config, policy, (current) =>
      promote(current, { ...input, now, candidateReadback })
    );
  },
  (effect, config) => effect.pipe(withReleaseWriter(config, "promote"))
);

export interface CoordinatedRestoreInput {
  readonly baseline: {
    readonly generation: number;
    /** Whether the webhooks service existed when the baseline was taken. */
    readonly webhooksPresent: boolean;
    readonly active: Pick<
      ServingRelease,
      "releaseId" | "revision" | "imageDigest"
    > | null;
  };
  readonly staged: {
    readonly generation: number;
    readonly releaseId: ReleaseId;
  };
}

/**
 * Where a recorded cutover stands, or null when the record shows any other
 * release decision than the ones the cutover itself makes.
 *
 * - `staged`: the promotion never decided its traffic change.
 * - `promoting`: it decided one, whose release may serve unverified.
 * - `withdrawn`: it took the decision back, because nothing was applied.
 * - `confirmed`: its checks passed and that was recorded, but the workflow
 *   did not learn of it, or an operator undoes it later.
 * - `restored`: the baseline is active again, with nothing left of the
 *   cutover, because an earlier restore finished.
 */
const cutoverStage = (
  record: ReleaseRecord,
  { baseline, staged }: CoordinatedRestoreInput
) => {
  const matchesBaseline = (deployment: VerifiedDeployment | null) =>
    baseline.active === null
      ? deployment === null
      : deployment?.releaseId === baseline.active.releaseId &&
        deployment.revision === baseline.active.revision &&
        deployment.imageDigest === baseline.active.imageDigest;
  if (staged.generation !== baseline.generation + 1) {
    return null;
  }
  const steps = record.generation - staged.generation;
  if (record.pendingApply !== null) {
    return steps === 1 &&
      record.pendingApply.operation === "promote" &&
      record.pendingApply.target.releaseId === staged.releaseId &&
      matchesBaseline(record.active)
      ? "promoting"
      : null;
  }
  if (
    record.candidate?.releaseId === staged.releaseId &&
    matchesBaseline(record.active)
  ) {
    if (steps === 0) {
      return "staged";
    }
    return steps === 2 ? "withdrawn" : null;
  }
  if (
    steps === 2 &&
    record.active?.releaseId === staged.releaseId &&
    matchesBaseline(record.previous)
  ) {
    return "confirmed";
  }
  return steps > 0 &&
    record.candidate === null &&
    matchesBaseline(record.active)
    ? "restored"
    : null;
};

/**
 * Return to the baseline a cutover recorded before it staged its release.
 * It may take over the lock that cutover's own promotion left in doubt, and
 * no other: the promotion has ended, and this restore undoes exactly it.
 */
export const restoreCoordinatedRelease = Effect.fn(
  "WorkspaceRelease.restoreCoordinatedRelease"
)(
  function* (
    config: WorkspaceStackConfig,
    input: CoordinatedRestoreInput,
    policy = defaultReleaseReadbackPolicy
  ) {
    const { baseline } = input;
    const { record } = yield* (yield* ReleaseRecordStore).read;
    const reached = cutoverStage(record, input);
    if (reached === null) {
      return yield* new CoordinatedReleaseState({
        reason:
          'The release record shows another decision than this cutover made, so it was not rolled back automatically. Nothing was changed. Compare "bun run release status" with the recorded baseline.',
      });
    }
    const nothingApplied =
      reached === "staged" || reached === "withdrawn" || reached === "restored";
    if (reached === "confirmed") {
      // The record names the release to undo as active, with nothing pending.
      // Until the restore is recorded or done, only the lock refuses the next
      // release.
      yield* markReleaseRecoveryNeeded;
    }
    if (baseline.active === null) {
      if (!nothingApplied) {
        yield* applyWithPinnedImages({
          action: "deploy",
          generation: record.generation,
          scope: "absence",
        });
      }
      yield* Effect.gen(function* () {
        const observed = yield* observeReleaseServices;
        if (observed.some(({ service }) => service !== null)) {
          return yield* new CoordinatedReleaseState({
            reason:
              "Recovery needed: a service of the first release still exists, so the rollback to no services is not verified.",
          });
        }
        yield* runLockedReleaseStep((current) =>
          Effect.succeed({
            record: {
              ...emptyReleaseRecord,
              writer: current.writer,
              generation: current.generation + 1,
              trafficGeneration: current.trafficGeneration,
            },
            result: undefined,
          })
        );
      });
      if (!nothingApplied) {
        yield* clearReleaseRecoveryNeeded;
      }
      yield* unpinStaleReleaseImages();
      return null;
    }
    if (nothingApplied) {
      const observed = yield* observeReleaseServices;
      const webhooksPresent = observed.some(
        ({ workload, service }) => workload === "webhooks" && service !== null
      );
      if (
        webhooksPresent === baseline.webhooksPresent &&
        servesActiveRelease(record, observed)
      ) {
        return servingReleaseOf(record);
      }
      if (reached === "restored") {
        return yield* new CoordinatedReleaseState({
          reason:
            'The baseline was restored already, but Cloud Run no longer serves it, so something else changed it since. Nothing was changed. Compare "bun run release status" with the live services.',
        });
      }
    }
    const now = yield* DateTime.now;
    const liveTemplate = yield* readLiveTemplate;
    const releaseId = baseline.active.releaseId;
    const serving = yield* decideAndApply(
      config,
      policy,
      (current) =>
        restore(current, {
          releaseId,
          expectedGeneration: record.generation,
          now,
          liveTemplate,
          specFingerprintOf: (digest) =>
            apiTemplateSpecFingerprint(config, digest),
        }).pipe(
          Effect.tap(({ pendingApply }) =>
            requireRevisionExists(pendingApply.target)
          )
        ),
      // A baseline from before the webhooks service had none: the restore
      // removes it with its mapping, whatever the failed cutover left.
      { withoutWebhooks: !baseline.webhooksPresent }
    );
    yield* clearReleaseRecoveryNeeded;
    return serving;
  },
  (effect, config, input, policy = defaultReleaseReadbackPolicy) =>
    effect.pipe(
      withReleaseWriter(config, "restore", {
        undoes: (record, lock) =>
          lock.operation === "promote" &&
          cutoverStage(record, input) === "promoting",
        settling: policy,
      })
    )
);
