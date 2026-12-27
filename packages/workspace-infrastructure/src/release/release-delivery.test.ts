import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as BunServices from "@effect/platform-bun/BunServices";
import { havePropsChanged } from "alchemy";
import { isOutput } from "alchemy/Output";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import { Command } from "effect/cli";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as Redacted from "effect/Redacted";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import {
  ImageDigest,
  type WorkspaceStackConfig,
  type WorkspaceWorkload,
} from "../config/stack-config";
import {
  previewConfig,
  sandboxConfig,
} from "../config/stack-config.test-utils";
import type { ObservedService } from "../readback";
import {
  apiServiceProps,
  apiTemplateSpecFingerprint,
  templateSpecAnnotation,
} from "../resources/service-declarations";
import { workloadUrl } from "../resources/workload-names";
import { evaluate } from "../stack-evaluation.test-utils";
import {
  declareWorkspaceFoundation,
  declareWorkspaceServices,
} from "../workspace-stack";
import { requireRecordCoversLiveService } from "./live-release-services";
import { ReleaseStack, releaseCommand } from "./release-command";
import {
  applyReleaseFoundation,
  confirmRelease,
  deliverRelease as deliverUnverified,
  promoteRelease,
  type ReleaseReadbackPolicy,
  readFencedReleaseRecord,
  recoverRelease,
  releaseBaseline,
  restoreCoordinatedRelease,
  restoreRelease,
  runStack,
  stackRunRecord,
  stageRelease,
} from "./release-delivery";
import {
  type FakeImageRegistryOptions,
  makeFakeImageRegistry,
} from "./release-image-pins.test-utils";
import {
  ReleaseImagePins,
  ReleaseReadbackUnavailable,
  ReleaseServiceApply,
  ReleaseServiceApplyFailed,
  ReleaseServiceReadback,
  type StackApplyRequest,
} from "./release-platform";
import { stage } from "./release-reconciler";
import {
  emptyReleaseRecord,
  GitSha,
  ReleaseId,
  type ReleaseRecord,
} from "./release-record";
import {
  makeInMemoryReleaseRecordStore,
  ReleaseRecordStore,
  ReleaseStoreUnavailable,
  runReleaseStep,
} from "./release-record-store";
import {
  unlockReleaseWriter,
  withReleaseWriter,
  writerDigestOf,
  writerFingerprint,
} from "./release-writer";

const shaA = GitSha.make("a".repeat(40));
const shaB = GitSha.make("b".repeat(40));
const shaC = GitSha.make("c".repeat(40));
const digestA = ImageDigest.make(`sha256:${"1".repeat(64)}`);
const digestB = ImageDigest.make(`sha256:${"2".repeat(64)}`);
const digestC = ImageDigest.make(`sha256:${"3".repeat(64)}`);

const policy: ReleaseReadbackPolicy = {
  attempts: 3,
  spacing: Duration.zero,
};

/** Deliver one build whose checks pass, so it becomes the good release. */
const deliverRelease = (
  ...[config, input, readbackPolicy]: Parameters<typeof deliverUnverified>
) =>
  Effect.gen(function* () {
    const { releaseId } = yield* deliverUnverified(
      config,
      input,
      readbackPolicy
    );
    const confirmed = yield* confirmRelease(config, releaseId, readbackPolicy);
    if (confirmed === null) {
      return yield* Effect.die("a confirmed release is active");
    }
    return confirmed;
  });

interface FakeCloudRunOptions {
  /** Fail the apply of these generations before the process starts. */
  readonly notStartedApplyOf?: ReadonlySet<number>;
  /** Fail the plan of these generations, before anything is deployed. */
  readonly failPlanOf?: ReadonlySet<number>;
  /** Fail the deploy of these generations as if the run died mid-apply. */
  readonly interruptApplyOf?: ReadonlySet<number>;
  /** Readback keeps showing the old traffic for this many reads per apply. */
  readonly trafficLagReads?: number;
  /** The digest Cloud Run reports for the next materialized revision. */
  readonly resolvedDigest?: ImageDigest;
  /** Runs before each candidate revision read, e.g. a competing writer. */
  readonly beforeRevisionRead?: Effect.Effect<
    void,
    unknown,
    ReleaseRecordStore
  >;
  /** The ingress Cloud Run reports for the tasks worker. */
  readonly tasksWorkerIngress?: string;
  /**
   * Runs inside each apply right after it read its record, while the
   * writer still holds the lock: a test can pause the apply here.
   */
  readonly afterRecordRead?: (
    request: StackApplyRequest
  ) => Effect.Effect<void, never, ReleaseRecordStore>;
}

/** Platform misbehaviour a test can switch on between runs. */
interface CloudRunFaults {
  /** The digest Cloud Run reports for the next materialized revision. */
  resolvedDigest?: ImageDigest;
  /** Workers keep running the image they had before the apply. */
  staleWorkers?: boolean;
  /** Each apply sends 10% of traffic to the newest tagged revision. */
  splitTraffic?: boolean;
  /** Workers stay missing for this many reads after the next apply. */
  missingWorkerReads?: number;
  /** Workers report a rollout without a URL for this many reads. */
  unsettledWorkerReads?: number;
  /** Services report a rollout in progress. */
  reconciling?: boolean;
  /** This many plans fail while a killed deploy's state lease lasts. */
  leasedPlans?: number;
  /** Services report a rollout in progress for this many API reads. */
  reconcilingReads?: number;
  /** Cloud Run deleted these revisions. */
  goneRevisions?: ReadonlySet<string>;
  /** The live API template's revision is not ready. */
  failedTemplate?: boolean;
  /** The stack config the apply declares from, after a config change. */
  config?: WorkspaceStackConfig;
  /** No webhooks service exists, as in a stack from before it. */
  webhooksAbsent?: boolean;
}

/**
 * A Cloud Run project that applies the API service exactly as the release
 * record declares it, read under the apply's generation fence.
 */
const makeFakeCloudRun = (options: FakeCloudRunOptions = {}) =>
  Effect.gen(function* () {
    const store = yield* ReleaseRecordStore;
    const faults: CloudRunFaults = { resolvedDigest: options.resolvedDigest };
    /** The generation of each deploy, in order. */
    const applies: Array<number | null> = [];
    const revisions = new Map<string, ImageDigest>();
    /** The spec fingerprint each revision was created with. */
    const revisionSpecs = new Map<string, string | undefined>();
    let api: ObservedService | null = null;
    let visible: ObservedService | null = null;
    let lagReads = 0;
    let workerDigest: ImageDigest | null = null;
    let missingWorkerReads = 0;
    let unsettledWorkerReads = 0;
    /** Every API template the applies declared: name and spec fingerprint. */
    const declaredTemplates: Array<{
      readonly revision: string | undefined;
      readonly specFingerprint: string | undefined;
    }> = [];
    /** The API template each `plan` command previewed, in order. */
    const plannedTemplates: Array<string | undefined> = [];
    /** Every stack run's declared record and clock, in order. */
    const stackRuns: Array<{
      readonly action: StackApplyRequest["action"];
      readonly declaring: ReleaseRecord;
      readonly now: DateTime.Utc;
    }> = [];

    const apply = ReleaseServiceApply.of({
      apply: (request) =>
        Effect.gen(function* () {
          const { generation } = request;
          if (
            generation !== null &&
            options.notStartedApplyOf?.has(generation)
          ) {
            return yield* new ReleaseServiceApplyFailed({
              generation,
              outcome: "not-started",
              reason: "the apply command did not start",
            });
          }
          const planning = request.action === "plan";
          if (!planning) {
            applies.push(generation);
          }
          const failed = (reason: string) =>
            new ReleaseServiceApplyFailed({
              generation,
              outcome: planning ? "not-started" : "unknown",
              reason,
            });
          if (planning && (faults.leasedPlans ?? 0) > 0) {
            faults.leasedPlans = (faults.leasedPlans ?? 0) - 1;
            return yield* failed("another deploy holds the state lease");
          }
          if (
            planning &&
            generation !== null &&
            options.failPlanOf?.has(generation)
          ) {
            return yield* failed("a permission is missing");
          }
          // The stack's own checks: the held lock's token, then the fence.
          const record = yield* (
            generation === null
              ? store.read.pipe(Effect.map(({ record }) => record))
              : readFencedReleaseRecord(generation)
          ).pipe(
            Effect.provideService(ReleaseRecordStore, store),
            Effect.mapError((error) => failed(error._tag))
          );
          if (
            record.writer?.holderDigest !== writerDigestOf(request.writer) ||
            record.writer.state !== "held"
          ) {
            return yield* failed("ReleaseWriterLost");
          }
          if (!planning) {
            yield* (options.afterRecordRead?.(request) ?? Effect.void).pipe(
              Effect.provideService(ReleaseRecordStore, store)
            );
          }
          if (
            !planning &&
            generation !== null &&
            options.interruptApplyOf?.has(generation)
          ) {
            return yield* failed("interrupted");
          }
          const config = faults.config ?? sandboxConfig;
          // The record the stack declares under the held lock's operation.
          const declaring = yield* stackRunRecord(
            config,
            record,
            record.writer.operation
          ).pipe(
            Effect.provideService(ReleaseServiceReadback, readback),
            Effect.mapError((error) => failed(error._tag))
          );
          stackRuns.push({
            action: request.action,
            declaring,
            now: yield* DateTime.now,
          });
          if (planning) {
            if (record.writer.operation === "plan") {
              plannedTemplates.push(
                apiServiceProps(config, declaring, yield* DateTime.now)
                  ?.template?.revision
              );
            }
            return;
          }
          if (request.scope === "absence") {
            api = null;
            visible = null;
            workerDigest = null;
            return;
          }
          const props = apiServiceProps(config, declaring, yield* DateTime.now);
          if (props === undefined) {
            return;
          }
          const revision = props.template?.revision;
          const image = props.template?.containers?.[0]?.image;
          const specFingerprint =
            props.template?.annotations?.[templateSpecAnnotation];
          // Cloud Run never re-creates an existing revision name: only the
          // live template's own name from its own spec re-declares cleanly.
          if (
            revision !== undefined &&
            revisionSpecs.has(revision) &&
            (api?.templateRevision !== revision ||
              revisionSpecs.get(revision) !== specFingerprint)
          ) {
            return yield* failed(`revision ${revision} already exists`);
          }
          if (revision !== undefined) {
            revisionSpecs.set(revision, specFingerprint);
          }
          if (revision !== undefined && Schema.is(Schema.String)(image)) {
            revisions.set(
              revision,
              faults.resolvedDigest ??
                ImageDigest.make(image.slice(image.indexOf("@") + 1))
            );
          }
          // The candidate apply selects only the API and its dependencies.
          if (request.scope !== "candidate" && !faults.staleWorkers) {
            workerDigest =
              (record.pendingApply?.target ?? record.active)?.imageDigest ??
              null;
          }
          // A full apply creates the webhooks service, or removes it when
          // the restore's baseline had none.
          if (request.scope !== "candidate") {
            faults.webhooksAbsent = request.withoutWebhooks === true;
          }
          const declared = (props.traffic ?? []).map((entry) => ({
            revision: entry.revision ?? "",
            percent: entry.percent ?? 0,
            tag: entry.tag,
            uri: `https://${entry.tag}---workspace-api.example.test`,
          }));
          const splitPercent = (index: number, percent: number) => {
            if (index === 0) {
              return 90;
            }
            return index === declared.length - 1 ? 10 : percent;
          };
          const traffic = faults.splitTraffic
            ? declared.map((entry, index) => ({
                ...entry,
                percent: splitPercent(index, entry.percent),
              }))
            : declared;
          api = {
            workload: "api",
            uri: workloadUrl(sandboxConfig, "api"),
            urls: [workloadUrl(sandboxConfig, "api")],
            ingress: props.ingress,
            invokerIamDisabled: props.invokerIamDisabled === true,
            terminalConditionState: "CONDITION_SUCCEEDED",
            reconciling: false,
            traffic,
            revisionDigests: Object.fromEntries(revisions),
            annotations: { ...props.annotations },
            templateRevision: props.template?.revision,
            templateImageDigest: Schema.is(Schema.String)(image)
              ? ImageDigest.make(image.slice(image.indexOf("@") + 1))
              : undefined,
            templateSpecFingerprint:
              props.template?.annotations?.[templateSpecAnnotation],
            templateReady: true,
          };
          lagReads = options.trafficLagReads ?? 0;
          missingWorkerReads = faults.missingWorkerReads ?? 0;
          unsettledWorkerReads = faults.unsettledWorkerReads ?? 0;
          declaredTemplates.push({
            revision: props.template?.revision,
            specFingerprint:
              props.template?.annotations?.[templateSpecAnnotation],
          });
        }),
    });

    const worker = (
      workload: Exclude<WorkspaceWorkload, "api">,
      imageDigest: ImageDigest
    ): ObservedService => ({
      workload,
      uri: workloadUrl(sandboxConfig, workload),
      urls: [workloadUrl(sandboxConfig, workload)],
      ingress:
        workload === "tasks-worker"
          ? (options.tasksWorkerIngress ?? "INGRESS_TRAFFIC_ALL")
          : "INGRESS_TRAFFIC_ALL",
      // Only the public webhooks service runs without the invoker check.
      invokerIamDisabled: workload === "webhooks",
      terminalConditionState: "CONDITION_SUCCEEDED",
      reconciling: faults.reconciling === true,
      traffic: [{ revision: `${workload}-00001`, percent: 100 }],
      revisionDigests: { [`${workload}-00001`]: imageDigest },
      annotations: {},
    });

    const readback = ReleaseServiceReadback.of({
      service: (workload) =>
        Effect.sync(() => {
          if (workload === "webhooks" && faults.webhooksAbsent) {
            return null;
          }
          if (workload !== "api") {
            if (missingWorkerReads > 0) {
              missingWorkerReads -= 1;
              return null;
            }
            if (workerDigest === null) {
              return null;
            }
            if (unsettledWorkerReads > 0) {
              unsettledWorkerReads -= 1;
              return {
                ...worker(workload, workerDigest),
                uri: undefined,
                urls: [],
                reconciling: true,
              };
            }
            return worker(workload, workerDigest);
          }
          if (lagReads > 0) {
            lagReads -= 1;
            return visible;
          }
          visible = api;
          const rollingOut = (faults.reconcilingReads ?? 0) > 0;
          if (rollingOut) {
            faults.reconcilingReads = (faults.reconcilingReads ?? 0) - 1;
          }
          return api === null
            ? null
            : {
                ...api,
                reconciling: rollingOut || faults.reconciling === true,
                templateReady: faults.failedTemplate !== true,
              };
        }),
      revision: (revision) =>
        (options.beforeRevisionRead ?? Effect.void).pipe(
          Effect.provideService(ReleaseRecordStore, store),
          Effect.orDie,
          Effect.as(
            revisions.has(revision) && !faults.goneRevisions?.has(revision)
              ? {
                  revision,
                  imageDigest: revisions.get(revision) ?? null,
                  ready: true,
                }
              : null
          )
        ),
    });

    /** Someone outside the release flow rolls out another API template. */
    const rollOutExternally = () => {
      const revision = "workspace-api-external-00001";
      revisions.set(revision, digestA);
      revisionSpecs.set(revision, "external");
      if (api !== null) {
        api = {
          ...api,
          templateRevision: revision,
          templateImageDigest: digestA,
          templateSpecFingerprint: "external",
        };
      }
    };

    return {
      apply,
      readback,
      applies,
      faults,
      declaredTemplates,
      plannedTemplates,
      stackRuns,
      rollOutExternally,
    };
  });

const setup = (
  options?: FakeCloudRunOptions,
  registryOptions?: FakeImageRegistryOptions
) =>
  Effect.gen(function* () {
    const reachable = yield* makeInMemoryReleaseRecordStore(emptyReleaseRecord);
    /** How many of the next calls Google Cloud does not answer. */
    const outages = { store: 0, readback: 0, lostAnswers: 0 };
    const answers = (service: "store" | "readback") => {
      outages[service] = Math.max(0, outages[service] - 1);
      return outages[service] === 0;
    };
    const storeDown = (operation: "read" | "write") =>
      new ReleaseStoreUnavailable({
        operation,
        status: 503,
        reason: "Cloud Storage answered 503",
      });
    const store = ReleaseRecordStore.of({
      read: Effect.suspend(() =>
        answers("store") ? reachable.read : Effect.fail(storeDown("read"))
      ),
      write: (record, version) =>
        Effect.suspend(() => {
          if (!answers("store")) return Effect.fail(storeDown("write"));
          const written = reachable.write(record, version);
          if (outages.lostAnswers === 0) return written;
          outages.lostAnswers -= 1;
          return Effect.andThen(written, Effect.fail(storeDown("write")));
        }),
    });
    const cloudRun = yield* makeFakeCloudRun(options).pipe(
      Effect.provideService(ReleaseRecordStore, store)
    );
    /** Stack applies and image registry calls, in order. */
    const events: Array<string> = [];
    const registry = makeFakeImageRegistry({ ...registryOptions, log: events });
    const apply = ReleaseServiceApply.of({
      apply: (request) =>
        Effect.sync(() => {
          events.push(
            `apply ${request.action}${request.scope === undefined ? "" : `:${request.scope}`}`
          );
        }).pipe(Effect.andThen(cloudRun.apply.apply(request))),
    });
    const provide = <A, E>(
      effect: Effect.Effect<
        A,
        E,
        | ReleaseImagePins
        | ReleaseRecordStore
        | ReleaseServiceApply
        | ReleaseServiceReadback
      >
    ) =>
      effect.pipe(
        Effect.provideService(ReleaseRecordStore, store),
        Effect.provideService(ReleaseServiceApply, apply),
        Effect.provideService(ReleaseServiceReadback, {
          ...cloudRun.readback,
          service: (workload) =>
            Effect.suspend(() =>
              answers("readback")
                ? cloudRun.readback.service(workload)
                : Effect.fail(
                    new ReleaseReadbackUnavailable({
                      resource: workload,
                      status: 503,
                      reason: "Cloud Run answered HTTP 503",
                    })
                  )
            ),
        }),
        Effect.provideService(ReleaseImagePins, registry.registry)
      );
    return {
      store,
      outages,
      events,
      registry,
      applies: cloudRun.applies,
      faults: cloudRun.faults,
      declaredTemplates: cloudRun.declaredTemplates,
      plannedTemplates: cloudRun.plannedTemplates,
      stackRuns: cloudRun.stackRuns,
      rollOutExternally: cloudRun.rollOutExternally,
      provide,
    };
  });

const errorOf = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) {
    throw new Error("expected a failure");
  }
  const reason = exit.cause.reasons[0];
  return reason?._tag === "Fail" ? reason.error : reason;
};

describe("fenced release delivery", () => {
  test("the first release creates the service and settles from readback", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { store, applies, provide } = yield* setup();
        const serving = yield* provide(
          deliverRelease(
            sandboxConfig,
            { sha: shaA, imageDigest: digestA },
            policy
          )
        );
        return { serving, stored: yield* store.read, applies };
      })
    );
    expect(result.serving).toMatchObject({
      releaseId: "r1-aaaaaaa",
      imageDigest: digestA,
      revision: "workspace-api-r1-aaaaaaa",
    });
    // Stage, promote and settle each advanced the record once.
    expect(result.serving.generation).toBe(3);
    // No candidate apply before the service exists; one traffic apply.
    expect(result.applies).toEqual([2]);
    expect(result.stored.record.pendingApply).toBeNull();
    expect(result.stored.record.active?.releaseId).toBe(
      ReleaseId.make("r1-aaaaaaa")
    );
  });

  test("a later release is verified as a zero-traffic revision before promotion", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { store, applies, provide } = yield* setup();
        yield* provide(
          deliverRelease(
            sandboxConfig,
            { sha: shaA, imageDigest: digestA },
            policy
          )
        );
        const serving = yield* provide(
          deliverRelease(
            sandboxConfig,
            { sha: shaB, imageDigest: digestB },
            policy
          )
        );
        return { serving, record: (yield* store.read).record, applies };
      })
    );
    expect(result.serving).toMatchObject({
      releaseId: "r4-bbbbbbb",
      imageDigest: digestB,
    });
    // Candidate materialization at the staged generation, then traffic.
    expect(result.applies).toEqual([2, 4, 5]);
    expect(result.record.previous?.releaseId).toBe(
      ReleaseId.make("r1-aaaaaaa")
    );
    expect(result.record.compatible.map((entry) => entry.releaseId)).toEqual([
      ReleaseId.make("r1-aaaaaaa"),
    ]);
  });

  test("restore returns traffic to the previous verified digest", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { store, provide } = yield* setup();
        yield* provide(
          deliverRelease(
            sandboxConfig,
            { sha: shaA, imageDigest: digestA },
            policy
          )
        );
        const promoted = yield* provide(
          deliverRelease(
            sandboxConfig,
            { sha: shaB, imageDigest: digestB },
            policy
          )
        );
        const settled = (yield* store.read).record;
        // Restoring the active release re-asserts its traffic only.
        const restored = yield* provide(
          restoreRelease(
            sandboxConfig,
            {
              releaseId: promoted.releaseId,
              expectedGeneration: promoted.generation,
            },
            policy
          )
        );
        const reasserted = (yield* store.read).record;
        const back = yield* provide(
          restoreRelease(
            sandboxConfig,
            {
              releaseId: settled.previous?.releaseId ?? promoted.releaseId,
              expectedGeneration: reasserted.generation,
            },
            policy
          )
        );
        return {
          settled,
          restored,
          reasserted,
          back,
          record: (yield* store.read).record,
        };
      })
    );
    expect(result.restored.releaseId).toBe(ReleaseId.make("r4-bbbbbbb"));
    expect(result.reasserted.active).toEqual(result.settled.active);
    expect(result.reasserted.previous).toEqual(result.settled.previous);
    expect(result.reasserted.compatible).toEqual(result.settled.compatible);
    expect(result.back).toMatchObject({
      releaseId: "r1-aaaaaaa",
      imageDigest: digestA,
      revision: "workspace-api-r1-aaaaaaa",
    });
    expect(result.record.previous?.releaseId).toBe(
      ReleaseId.make("r4-bbbbbbb")
    );
  });

  test("a restore fenced on a superseded generation changes nothing", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { store, applies, provide } = yield* setup();
        const first = yield* provide(
          deliverRelease(
            sandboxConfig,
            { sha: shaA, imageDigest: digestA },
            policy
          )
        );
        yield* provide(
          deliverRelease(
            sandboxConfig,
            { sha: shaB, imageDigest: digestB },
            policy
          )
        );
        const before = yield* store.read;
        const appliesBefore = applies.length;
        const exit = yield* provide(
          restoreRelease(
            sandboxConfig,
            {
              releaseId: first.releaseId,
              expectedGeneration: first.generation,
            },
            policy
          ).pipe(Effect.exit)
        );
        return {
          exit,
          before,
          after: yield* store.read,
          newApplies: applies.length - appliesBefore,
        };
      })
    );
    expect(errorOf(result.exit)).toMatchObject({
      _tag: "StaleReleaseGeneration",
      expectedGeneration: 3,
      currentGeneration: 6,
    });
    // Only the writer lock came and went.
    expect(result.after.record).toEqual(result.before.record);
    expect(result.newApplies).toBe(0);
  });

  test("an interrupted traffic apply stays pending and recovery settles it once unlocked", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { store, applies, provide } = yield* setup({
          interruptApplyOf: new Set([2]),
        });
        const interrupted = yield* provide(
          deliverRelease(
            sandboxConfig,
            { sha: shaA, imageDigest: digestA },
            policy
          ).pipe(Effect.exit)
        );
        const pending = (yield* store.read).record.pendingApply;
        return { interrupted, pending, store, applies, provide };
      })
    );
    expect(errorOf(result.interrupted)).toMatchObject({
      _tag: "ReleaseServiceApplyFailed",
      generation: 2,
      outcome: "unknown",
    });
    expect(result.pending?.target.releaseId).toBe(ReleaseId.make("r1-aaaaaaa"));

    // The interruption was transient: the next run re-applies generation 2
    // once an operator confirmed the old run ended and unlocked it.
    const recovered = await Effect.runPromise(
      Effect.gen(function* () {
        const { provide } = yield* setup();
        return yield* provide(
          Effect.gen(function* () {
            // Seed the new run's store with the interrupted run's record.
            const store = yield* ReleaseRecordStore;
            const seeded = yield* store.read;
            const interrupted = (yield* result.store.read).record;
            yield* store.write(interrupted, seeded.version);
            const blocked = yield* recoverRelease(sandboxConfig, policy).pipe(
              Effect.exit
            );
            yield* unlockReleaseWriter(
              sandboxConfig,
              interrupted.writer === null
                ? ""
                : writerFingerprint(interrupted.writer.holderDigest)
            );
            return {
              blocked,
              settled: yield* recoverRelease(sandboxConfig, policy),
            };
          })
        );
      })
    );
    expect(errorOf(recovered.blocked)).toMatchObject({
      _tag: "ReleaseWriterBusy",
      state: "in-doubt",
    });
    expect(recovered.settled).toMatchObject({
      releaseId: "r1-aaaaaaa",
      imageDigest: digestA,
    });
  });

  test("recovery is a no-op without a pending apply", async () => {
    const recovered = await Effect.runPromise(
      Effect.gen(function* () {
        const { provide } = yield* setup();
        return yield* provide(recoverRelease(sandboxConfig, policy));
      })
    );
    expect(recovered).toBeNull();
  });

  test("lagging readback settles once traffic shows the target", async () => {
    const serving = await Effect.runPromise(
      Effect.gen(function* () {
        const { provide } = yield* setup({ trafficLagReads: 2 });
        return yield* provide(
          deliverRelease(
            sandboxConfig,
            { sha: shaA, imageDigest: digestA },
            policy
          )
        );
      })
    );
    expect(serving.releaseId).toBe(ReleaseId.make("r1-aaaaaaa"));
  });

  test("readback that never converges keeps the intent pending", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { store, provide } = yield* setup({
          trafficLagReads: policy.attempts,
        });
        const exit = yield* provide(
          deliverRelease(
            sandboxConfig,
            { sha: shaA, imageDigest: digestA },
            policy
          ).pipe(Effect.exit)
        );
        return { exit, record: (yield* store.read).record };
      })
    );
    expect(errorOf(result.exit)).toMatchObject({
      _tag: "ReleaseApplyNotObserved",
      intended: "r1-aaaaaaa",
    });
    expect(result.record.pendingApply?.target.releaseId).toBe(
      ReleaseId.make("r1-aaaaaaa")
    );
    expect(result.record.active).toBeNull();
  });

  test("a candidate whose resolved digest differs is never promoted", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { store, provide } = yield* setup();
        yield* provide(
          deliverRelease(
            sandboxConfig,
            { sha: shaA, imageDigest: digestA },
            policy
          )
        );
        const { provide: provideTampered } = yield* setup({
          resolvedDigest: digestC,
        });
        const exit = yield* provideTampered(
          Effect.gen(function* () {
            const seeded = yield* ReleaseRecordStore;
            yield* seeded.write(
              (yield* store.read).record,
              (yield* seeded.read).version
            );
            return yield* deliverRelease(
              sandboxConfig,
              { sha: shaB, imageDigest: digestB },
              policy
            );
          }).pipe(Effect.exit)
        );
        return { exit };
      })
    );
    expect(errorOf(result.exit)).toMatchObject({
      _tag: "CandidateNotVerified",
      releaseId: "r4-bbbbbbb",
    });
  });

  test("a competing run that stages first fences out the promotion", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        let armed = false;
        let competed = false;
        const { store, provide } = yield* setup({
          // The competing run stages while the second delivery verifies.
          beforeRevisionRead: Effect.suspend(() => {
            if (!armed || competed) {
              return Effect.void;
            }
            competed = true;
            return runReleaseStep((record) =>
              stage(record, {
                expectedGeneration: record.generation,
                sha: shaC,
                imageDigest: digestC,
                origin: "cloud-run",
                liveTemplate: null,
                now: DateTime.makeUnsafe("2026-11-22T10:00:00Z"),
              }).pipe(
                Effect.map((staged) => ({
                  record: staged.record,
                  result: null,
                }))
              )
            );
          }),
        });
        yield* provide(
          deliverRelease(
            sandboxConfig,
            { sha: shaA, imageDigest: digestA },
            policy
          )
        );
        armed = true;
        const exit = yield* provide(
          deliverRelease(
            sandboxConfig,
            { sha: shaB, imageDigest: digestB },
            policy
          ).pipe(Effect.exit)
        );
        return { exit, record: (yield* store.read).record };
      })
    );
    expect(errorOf(result.exit)).toMatchObject({
      _tag: "StaleReleaseGeneration",
      expectedGeneration: 4,
      currentGeneration: 5,
    });
    expect(result.record.candidate?.releaseId).toBe(
      ReleaseId.make("r5-ccccccc")
    );
    expect(result.record.pendingApply).toBeNull();
    expect(result.record.active?.releaseId).toBe(ReleaseId.make("r1-aaaaaaa"));
  });

  test("worker contract drift blocks settlement", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { store, provide } = yield* setup({
          tasksWorkerIngress: "INGRESS_TRAFFIC_INTERNAL_ONLY",
        });
        const exit = yield* provide(
          deliverRelease(
            sandboxConfig,
            { sha: shaA, imageDigest: digestA },
            policy
          ).pipe(Effect.exit)
        );
        return { exit, record: (yield* store.read).record };
      })
    );
    expect(errorOf(result.exit)).toMatchObject({
      _tag: "ReleaseServiceDrift",
      drift: [
        {
          workload: "tasks-worker",
          field: "ingress",
          observed: "INGRESS_TRAFFIC_INTERNAL_ONLY",
        },
      ],
    });
    expect(result.record.pendingApply).not.toBeNull();
  });

  test("a lost record never restarts history over a live service", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { store, provide } = yield* setup();
        yield* provide(
          deliverRelease(
            sandboxConfig,
            { sha: shaA, imageDigest: digestA },
            policy
          )
        );
        // The record object is deleted: the store reads the empty record.
        const live = yield* store.read;
        yield* store.write(emptyReleaseRecord, live.version);
        const exit = yield* provide(
          deliverRelease(
            sandboxConfig,
            { sha: shaB, imageDigest: digestB },
            policy
          ).pipe(Effect.exit)
        );
        return { exit, record: (yield* store.read).record };
      })
    );
    expect(errorOf(result.exit)).toMatchObject({
      _tag: "ReleaseRecordLost",
      liveWorkloads: ["api", "tasks-worker", "scheduler-worker", "webhooks"],
    });
    expect(result.record).toEqual(emptyReleaseRecord);
  });

  test("a record from before the API rename is refused except by a teardown", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { store, stackRuns, provide } = yield* setup();
        yield* provide(deliver(shaA, digestA));
        // The record still names the old web service's revisions.
        const live = yield* store.read;
        const { active, materialized } = live.record;
        if (active === null || materialized === null) {
          return yield* Effect.die(
            new Error("the first release did not serve")
          );
        }
        const renamed = (revision: string) =>
          revision.replace(/^workspace-api-/, "workspace-web-");
        const preRename = {
          ...live.record,
          active: { ...active, revision: renamed(active.revision) },
          materialized: {
            ...materialized,
            revision: renamed(materialized.revision),
          },
        };
        yield* store.write(preRename, live.version);
        const runsBefore = stackRuns.length;
        const exit = yield* provide(deliver(shaB, digestB).pipe(Effect.exit));
        const deploy = yield* provide(
          withReleaseWriter(
            sandboxConfig,
            "deploy"
          )(Effect.void).pipe(Effect.exit)
        );
        const record = (yield* store.read).record;
        // Only the teardown may take the lock over it, so the stack drains.
        const teardown = yield* provide(
          withReleaseWriter(
            sandboxConfig,
            "destroy"
          )(Effect.succeed("torn down")).pipe(Effect.exit)
        );
        return {
          exit,
          deploy,
          teardown,
          preRename,
          record,
          newRuns: stackRuns.length - runsBefore,
          lockAfterTeardown: (yield* store.read).record.writer,
        };
      })
    );
    expect(errorOf(result.deploy)).toMatchObject({
      _tag: "ReleaseRecordNamesOtherService",
    });
    expect(result.teardown).toEqual(Exit.succeed("torn down"));
    expect(result.lockAfterTeardown).toBeNull();
    expect(errorOf(result.exit)).toMatchObject({
      _tag: "ReleaseRecordNamesOtherService",
      revisions: expect.arrayContaining([
        expect.stringMatching(/^workspace-web-/),
      ]),
    });
    // No candidate was staged and no stack run was attempted.
    expect(result.record).toEqual(result.preRename);
    expect(result.newRuns).toBe(0);
  });
});

const deliver = (sha: GitSha, imageDigest: ImageDigest) =>
  deliverRelease(sandboxConfig, { sha, imageDigest }, policy);

describe("release readback gates", () => {
  test("promotion waits for the active release to hold all traffic and the candidate none", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { store, faults, provide } = yield* setup();
        yield* provide(deliver(shaA, digestA));
        faults.splitTraffic = true;
        const exit = yield* provide(deliver(shaB, digestB).pipe(Effect.exit));
        return { exit, record: (yield* store.read).record };
      })
    );
    expect(errorOf(result.exit)).toMatchObject({
      _tag: "CandidateNotVerified",
      releaseId: "r4-bbbbbbb",
    });
    expect(result.record.pendingApply).toBeNull();
    expect(result.record.active?.releaseId).toBe(ReleaseId.make("r1-aaaaaaa"));
  });

  test("settlement waits for both workers to run the target image", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { store, faults, provide } = yield* setup();
        yield* provide(deliver(shaA, digestA));
        faults.staleWorkers = true;
        const exit = yield* provide(deliver(shaB, digestB).pipe(Effect.exit));
        const pending = (yield* store.read).record;
        faults.staleWorkers = false;
        const recovered = yield* provide(recoverRelease(sandboxConfig, policy));
        return { exit, pending, recovered };
      })
    );
    expect(errorOf(result.exit)).toMatchObject({
      _tag: "ReleaseApplyNotObserved",
      intended: "r4-bbbbbbb",
    });
    expect(result.pending.pendingApply?.target.releaseId).toBe(
      ReleaseId.make("r4-bbbbbbb")
    );
    expect(result.recovered?.releaseId).toBe(ReleaseId.make("r4-bbbbbbb"));
  });
});

describe("restore after a failed candidate", () => {
  /** Two settled releases, then a third whose candidate fails. */
  const failCandidate = (fault: "digest" | "apply") =>
    Effect.gen(function* () {
      const { store, faults, provide } = yield* setup({
        // Generation 7 stages the third release's candidate.
        interruptApplyOf: fault === "apply" ? new Set([7]) : undefined,
      });
      yield* provide(deliver(shaA, digestA));
      yield* provide(deliver(shaB, digestB));
      if (fault === "digest") {
        faults.resolvedDigest = digestA;
      }
      const failed = yield* provide(deliver(shaC, digestC).pipe(Effect.exit));
      faults.resolvedDigest = undefined;
      const lock = (yield* store.read).record.writer;
      if (lock !== null) {
        // The failed apply left its lock in doubt; the operator clears it.
        yield* provide(
          unlockReleaseWriter(
            sandboxConfig,
            writerFingerprint(lock.holderDigest)
          )
        );
      }
      const before = yield* store.read;
      const restored = yield* provide(
        restoreRelease(
          sandboxConfig,
          {
            releaseId: ReleaseId.make("r1-aaaaaaa"),
            expectedGeneration: before.record.generation,
          },
          policy
        )
      );
      const record = (yield* store.read).record;
      return {
        failed,
        restored,
        record,
        api: apiServiceProps(sandboxConfig, record, yield* DateTime.now),
      };
    });

  test("keeps a landed candidate template and drops its traffic tag", async () => {
    const result = await Effect.runPromise(failCandidate("digest"));
    expect(errorOf(result.failed)).toMatchObject({
      _tag: "CandidateNotVerified",
    });
    expect(result.restored.releaseId).toBe(ReleaseId.make("r1-aaaaaaa"));
    expect(result.record.candidate).toBeNull();
    // Cloud Run already runs the candidate's template: it stays declared.
    expect(result.record.materialized?.revision).toBe(
      "workspace-api-r7-ccccccc"
    );
    expect(result.api?.template?.revision).toBe("workspace-api-r7-ccccccc");
    expect(result.api?.traffic?.map((entry) => entry.revision)).not.toContain(
      "workspace-api-r7-ccccccc"
    );
  });

  test("keeps the materialized template when the candidate never landed", async () => {
    const result = await Effect.runPromise(failCandidate("apply"));
    expect(errorOf(result.failed)).toMatchObject({
      _tag: "ReleaseServiceApplyFailed",
    });
    expect(result.record.candidate).toBeNull();
    expect(result.record.materialized?.revision).toBe(
      "workspace-api-r4-bbbbbbb"
    );
    expect(result.api?.template?.revision).toBe("workspace-api-r4-bbbbbbb");
    expect(result.api?.traffic?.map((entry) => entry.revision)).not.toContain(
      "workspace-api-r7-ccccccc"
    );
  });
});

describe("lost release record", () => {
  test("recovery reports a lost record instead of nothing pending", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { store, provide } = yield* setup();
        yield* provide(deliver(shaA, digestA));
        const live = yield* store.read;
        yield* store.write(emptyReleaseRecord, live.version);
        return yield* provide(
          recoverRelease(sandboxConfig, policy).pipe(Effect.exit)
        );
      })
    );
    expect(errorOf(result)).toMatchObject({ _tag: "ReleaseRecordLost" });
  });

  test("a live worker alone proves the record was lost", async () => {
    const exit = await Effect.runPromiseExit(
      requireRecordCoversLiveService(emptyReleaseRecord).pipe(
        Effect.provideService(
          ReleaseServiceReadback,
          ReleaseServiceReadback.of({
            service: (workload) =>
              Effect.succeed(
                workload === "scheduler-worker"
                  ? {
                      workload,
                      uri: undefined,
                      urls: [],
                      ingress: "INGRESS_TRAFFIC_ALL",
                      invokerIamDisabled: false,
                      terminalConditionState: "CONDITION_SUCCEEDED",
                      reconciling: false,
                      traffic: [],
                      revisionDigests: {},
                      annotations: {},
                    }
                  : null
              ),
            revision: () => Effect.succeed(null),
          })
        )
      )
    );
    expect(errorOf(exit)).toMatchObject({
      _tag: "ReleaseRecordLost",
      liveWorkloads: ["scheduler-worker"],
    });
  });
});

const fingerprintOf = (record: ReleaseRecord) =>
  record.writer === null ? "" : writerFingerprint(record.writer.holderDigest);

describe("release writer lock", () => {
  test("a writer paused after its fence read keeps every other writer out", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const reached = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        let pauseNext = false;
        const { store, applies, provide } = yield* setup({
          afterRecordRead: () =>
            pauseNext
              ? Effect.gen(function* () {
                  pauseNext = false;
                  yield* Deferred.succeed(reached, undefined);
                  yield* Deferred.await(resume);
                })
              : Effect.void,
        });
        yield* provide(deliver(shaA, digestA));
        pauseNext = true;
        // Run A applies the candidate and stops right after its fence read.
        const runA = yield* Effect.forkChild(provide(deliver(shaB, digestB)));
        yield* Deferred.await(reached);
        const paused = yield* store.read;
        const appliesWhilePaused = applies.length;
        const refused = yield* Effect.all([
          provide(deliver(shaC, digestC).pipe(Effect.exit)),
          provide(
            restoreRelease(
              sandboxConfig,
              {
                releaseId: ReleaseId.make("r1-aaaaaaa"),
                expectedGeneration: paused.record.generation,
              },
              policy
            ).pipe(Effect.exit)
          ),
          provide(recoverRelease(sandboxConfig, policy).pipe(Effect.exit)),
          provide(runStack(sandboxConfig, "deploy").pipe(Effect.exit)),
          provide(runStack(sandboxConfig, "plan").pipe(Effect.exit)),
        ]);
        const afterRefusals = yield* store.read;
        const newApplies = applies.length - appliesWhilePaused;
        yield* Deferred.succeed(resume, undefined);
        const servedA = yield* Fiber.join(runA);
        // Once A finished, the next writer proceeds.
        const servedB = yield* provide(deliver(shaC, digestC));
        return {
          refused,
          paused,
          afterRefusals,
          newApplies,
          servedA,
          servedB,
          final: (yield* store.read).record,
        };
      })
    );
    for (const exit of result.refused) {
      expect(errorOf(exit)).toMatchObject({
        _tag: "ReleaseWriterBusy",
        operation: "deliver",
        state: "held",
      });
    }
    expect(result.afterRefusals).toEqual(result.paused);
    expect(result.newApplies).toBe(0);
    expect(result.servedA.releaseId).toBe(ReleaseId.make("r4-bbbbbbb"));
    expect(result.servedB.releaseId).toBe(ReleaseId.make("r7-ccccccc"));
    expect(result.final.writer).toBeNull();
  });

  test("a failed apply leaves the lock in doubt until an operator unlocks it", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { store, faults, provide } = yield* setup({
          interruptApplyOf: new Set([5]),
        });
        yield* provide(deliver(shaA, digestA));
        const failed = yield* provide(deliver(shaB, digestB).pipe(Effect.exit));
        const inDoubt = (yield* store.read).record;
        const blocked = yield* provide(
          deliver(shaC, digestC).pipe(Effect.exit)
        );
        const wrongHolder = yield* provide(
          unlockReleaseWriter(sandboxConfig, "000000000000").pipe(Effect.exit)
        );
        faults.reconciling = true;
        const rollingOut = yield* provide(
          unlockReleaseWriter(sandboxConfig, fingerprintOf(inDoubt)).pipe(
            Effect.exit
          )
        );
        const stillLocked = (yield* store.read).record;
        faults.reconciling = false;
        const cleared = yield* provide(
          unlockReleaseWriter(sandboxConfig, fingerprintOf(inDoubt))
        );
        // The pending promote of r4 is superseded by a restore of the
        // active release, which keeps the release history.
        const restored = yield* provide(
          restoreRelease(
            sandboxConfig,
            {
              releaseId: ReleaseId.make("r1-aaaaaaa"),
              expectedGeneration: (yield* store.read).record.generation,
            },
            policy
          )
        );
        return {
          failed,
          inDoubt,
          blocked,
          wrongHolder,
          rollingOut,
          stillLocked,
          cleared,
          restored,
          final: (yield* store.read).record,
        };
      })
    );
    expect(errorOf(result.failed)).toMatchObject({
      _tag: "ReleaseServiceApplyFailed",
      outcome: "unknown",
    });
    expect(result.inDoubt.writer).toMatchObject({
      operation: "deliver",
      state: "in-doubt",
    });
    expect(result.inDoubt.pendingApply?.target.releaseId).toBe(
      ReleaseId.make("r4-bbbbbbb")
    );
    expect(errorOf(result.blocked)).toMatchObject({
      _tag: "ReleaseWriterBusy",
      state: "in-doubt",
    });
    expect(errorOf(result.wrongHolder)).toMatchObject({
      _tag: "ReleaseWriterNotHeld",
    });
    expect(errorOf(result.rollingOut)).toMatchObject({
      _tag: "ReleaseServicesReconciling",
    });
    expect(result.stillLocked.writer).toEqual(result.inDoubt.writer);
    expect(result.cleared).toMatchObject({
      holder: fingerprintOf(result.inDoubt),
      state: "in-doubt",
    });
    expect(JSON.stringify(result.cleared)).not.toContain(
      result.inDoubt.writer?.holderDigest ?? "<none>"
    );
    expect(result.restored.releaseId).toBe(ReleaseId.make("r1-aaaaaaa"));
    expect(result.final).toMatchObject({
      pendingApply: null,
      candidate: null,
      writer: null,
      active: result.inDoubt.active,
      previous: result.inDoubt.previous,
      compatible: result.inDoubt.compatible,
      // r4's candidate template landed before its promotion failed.
      materialized: { revision: "workspace-api-r4-bbbbbbb" },
    });
  });

  test("a writer whose lock was taken over stops before its next step", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const usurper = writerDigestOf(Redacted.make("another-writer"));
        const { store, provide } = yield* setup({
          afterRecordRead: () =>
            Effect.gen(function* () {
              // An operator unlocked the run and another writer took over.
              const store = yield* ReleaseRecordStore;
              const current = yield* store.read.pipe(Effect.orDie);
              yield* store
                .write(
                  {
                    ...current.record,
                    writer: {
                      holderDigest: usurper,
                      operation: "recover",
                      acquiredAt: "2026-11-22T10:00:00Z",
                      state: "held",
                    },
                  },
                  current.version
                )
                .pipe(Effect.orDie);
            }),
        });
        const exit = yield* provide(deliver(shaA, digestA).pipe(Effect.exit));
        return { exit, usurper, record: (yield* store.read).record };
      })
    );
    expect(errorOf(result.exit)).toMatchObject({
      _tag: "ReleaseWriterLost",
      heldFingerprint: writerFingerprint(result.usurper),
    });
    // Nothing was settled, and the other writer's lock is left alone.
    expect(result.record.pendingApply?.target.releaseId).toBe(
      ReleaseId.make("r1-aaaaaaa")
    );
    expect(result.record.writer?.holderDigest).toBe(result.usurper);
  });

  test("preview operations refuse before reading or writing the record", async () => {
    const untouched = ReleaseRecordStore.of({
      read: Effect.die("preview read the record"),
      write: () => Effect.die("preview wrote the record"),
    });
    const exits = await Effect.runPromise(
      Effect.gen(function* () {
        const { provide } = yield* setup();
        return yield* provide(
          Effect.all([
            deliverRelease(
              previewConfig,
              { sha: shaA, imageDigest: digestA },
              policy
            ).pipe(Effect.exit),
            restoreRelease(
              previewConfig,
              {
                releaseId: ReleaseId.make("r1-aaaaaaa"),
                expectedGeneration: 0,
              },
              policy
            ).pipe(Effect.exit),
            recoverRelease(previewConfig, policy).pipe(Effect.exit),
            runStack(previewConfig, "deploy").pipe(Effect.exit),
            unlockReleaseWriter(previewConfig, "000000000000").pipe(
              Effect.exit
            ),
          ]).pipe(Effect.provideService(ReleaseRecordStore, untouched))
        );
      })
    );
    for (const exit of exits) {
      expect(errorOf(exit)).toMatchObject({
        _tag: "PreviewServicesUnprotected",
      });
    }
  });

  test("a plain stack run refuses a pending traffic change", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { store, applies, provide } = yield* setup({
          trafficLagReads: 10,
        });
        yield* provide(deliver(shaA, digestA).pipe(Effect.exit));
        const appliesBefore = applies.length;
        const exit = yield* provide(
          runStack(sandboxConfig, "deploy").pipe(Effect.exit)
        );
        return {
          exit,
          newApplies: applies.length - appliesBefore,
          record: (yield* store.read).record,
        };
      })
    );
    expect(errorOf(result.exit)).toMatchObject({ _tag: "ReleaseApplyPending" });
    expect(result.newApplies).toBe(0);
    expect(result.record.writer).toBeNull();
  });

  test("a plain stack run applies unfenced and releases the lock", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { store, applies, stackRuns, provide } = yield* setup();
        yield* provide(deliver(shaA, digestA));
        yield* provide(runStack(sandboxConfig, "deploy"));
        yield* provide(runStack(sandboxConfig, "plan"));
        return { applies, stackRuns, record: (yield* store.read).record };
      })
    );
    expect(result.applies.at(-1)).toBeNull();
    // A deploy is planned first; the plan command deploys nothing.
    expect(result.stackRuns.slice(-3).map(({ action }) => action)).toEqual([
      "plan",
      "deploy",
      "plan",
    ]);
    expect(result.record.writer).toBeNull();
  });
});

describe("recovery from a failed apply", () => {
  test("a first release whose apply failed is replaced in one stage and promote step", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { store, applies, provide } = yield* setup({
          interruptApplyOf: new Set([2]),
        });
        yield* provide(deliver(shaA, digestA).pipe(Effect.exit));
        const failed = (yield* store.read).record;
        yield* provide(
          unlockReleaseWriter(sandboxConfig, fingerprintOf(failed))
        );
        const served = yield* provide(deliver(shaB, digestB));
        return { failed, served, applies, record: (yield* store.read).record };
      })
    );
    expect(result.failed.pendingApply?.operation).toBe("promote");
    expect(result.served).toMatchObject({
      releaseId: "r3-bbbbbbb",
      imageDigest: digestB,
    });
    // One apply for the replacement: no candidate stage before it.
    expect(result.applies).toEqual([2, 3]);
    expect(result.record).toMatchObject({
      active: { releaseId: "r3-bbbbbbb" },
      materialized: { releaseId: "r3-bbbbbbb" },
      previous: null,
      candidate: null,
      pendingApply: null,
    });
  });

  test("a replaced candidate whose template landed becomes the materialized template", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { store, faults, provide } = yield* setup();
        yield* provide(deliver(shaA, digestA));
        faults.splitTraffic = true;
        yield* provide(deliver(shaB, digestB).pipe(Effect.exit));
        const afterB = (yield* store.read).record;
        yield* provide(deliver(shaC, digestC).pipe(Effect.exit));
        return { afterB, afterC: (yield* store.read).record };
      })
    );
    expect(result.afterB.candidate?.releaseId).toBe(
      ReleaseId.make("r4-bbbbbbb")
    );
    expect(result.afterB.materialized?.releaseId).toBe(
      ReleaseId.make("r1-aaaaaaa")
    );
    expect(result.afterC.candidate?.releaseId).toBe(
      ReleaseId.make("r5-ccccccc")
    );
    expect(result.afterC.materialized?.releaseId).toBe(
      ReleaseId.make("r4-bbbbbbb")
    );
  });

  test("a worker missing after an apply is retried until it appears", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { store, faults, provide } = yield* setup();
        // One settle attempt reads both workers once.
        faults.missingWorkerReads = 2;
        const served = yield* provide(deliver(shaA, digestA));
        faults.missingWorkerReads = 100;
        const stuck = yield* provide(deliver(shaB, digestB).pipe(Effect.exit));
        return { served, stuck, record: (yield* store.read).record };
      })
    );
    expect(result.served.releaseId).toBe(ReleaseId.make("r1-aaaaaaa"));
    expect(errorOf(result.stuck)).toMatchObject({
      _tag: "ReleaseApplyNotObserved",
      observed: {
        "tasks-worker": { servingRevision: null },
        "scheduler-worker": { servingRevision: null },
      },
    });
    // Readback that never converged keeps the intent pending, lock released.
    expect(result.record.pendingApply?.target.releaseId).toBe(
      ReleaseId.make("r4-bbbbbbb")
    );
    expect(result.record.writer).toBeNull();
  });
});

describe("declared API template", () => {
  const restoreFirst = (expectedGeneration: number) =>
    restoreRelease(
      sandboxConfig,
      { releaseId: ReleaseId.make("r1-aaaaaaa"), expectedGeneration },
      policy
    );

  test("restore over a failed template mints a fresh name and settles", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { store, faults, provide } = yield* setup();
        yield* provide(deliver(shaA, digestA));
        yield* provide(deliver(shaB, digestB));
        faults.failedTemplate = true;
        const before = (yield* store.read).record;
        const served = yield* provide(restoreFirst(before.generation));
        return { served, record: (yield* store.read).record };
      })
    );
    expect(result.served.revision).toBe("workspace-api-r1-aaaaaaa");
    expect(result.record.materialized).toMatchObject({
      releaseId: "r1-aaaaaaa",
      template: { revision: "workspace-api-r1-aaaaaaa-t7" },
    });
  });

  test("recovery re-applies the persisted template name", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { store, faults, applies, provide } = yield* setup({
          // Generation 7 is the restore's traffic apply.
          interruptApplyOf: new Set([7]),
        });
        yield* provide(deliver(shaA, digestA));
        yield* provide(deliver(shaB, digestB));
        faults.failedTemplate = true;
        yield* provide(
          restoreFirst((yield* store.read).record.generation).pipe(Effect.exit)
        );
        const pending = (yield* store.read).record;
        yield* provide(
          unlockReleaseWriter(sandboxConfig, fingerprintOf(pending))
        );
        const recovered = yield* Effect.exit(
          provide(recoverRelease(sandboxConfig, policy))
        );
        return {
          pending,
          recovered,
          applies,
          record: (yield* store.read).record,
        };
      })
    );
    expect(result.pending.materialized?.template?.revision).toBe(
      "workspace-api-r1-aaaaaaa-t7"
    );
    // The fake interrupts every apply of generation 7, so recovery re-applies
    // the same declaration; its template keeps the persisted name.
    expect(result.applies.slice(-2)).toEqual([7, 7]);
    expect(result.record.materialized).toEqual(result.pending.materialized);
  });

  test("a plain deploy after a config change mints a template name once", async () => {
    const changed: WorkspaceStackConfig = {
      ...sandboxConfig,
      capacity: {
        ...sandboxConfig.capacity,
        apiMaxInstances: sandboxConfig.capacity.apiMaxInstances + 1,
      },
    };
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { store, faults, provide } = yield* setup();
        yield* provide(deliver(shaA, digestA));
        faults.config = changed;
        yield* provide(runStack(changed, "deploy"));
        const first = (yield* store.read).record;
        yield* provide(runStack(changed, "deploy"));
        return { first, second: (yield* store.read).record };
      })
    );
    expect(result.first.materialized?.template?.revision).toBe(
      `workspace-api-r1-aaaaaaa-t${result.first.generation}`
    );
    expect(result.second.materialized).toEqual(result.first.materialized);
    expect(result.second.generation).toBe(result.first.generation);
  });

  test("recovery refuses to re-declare a landed template name from a changed spec", async () => {
    const changed: WorkspaceStackConfig = {
      ...sandboxConfig,
      capacity: {
        ...sandboxConfig.capacity,
        apiMaxInstances: sandboxConfig.capacity.apiMaxInstances + 1,
      },
    };
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { store, faults, applies, declaredTemplates, provide } =
          yield* setup();
        yield* provide(deliver(shaA, digestA));
        yield* provide(deliver(shaB, digestB));
        // The restore's API template lands, but its workers never show up.
        faults.failedTemplate = true;
        faults.missingWorkerReads = 100;
        yield* provide(
          restoreFirst((yield* store.read).record.generation).pipe(Effect.exit)
        );
        faults.failedTemplate = false;
        faults.missingWorkerReads = 0;
        const landed = (yield* store.read).record;
        // The config changes before anyone recovers.
        faults.config = changed;
        const appliesBefore = applies.length;
        const refused = yield* provide(
          recoverRelease(changed, policy).pipe(Effect.exit)
        );
        const newApplies = applies.length - appliesBefore;
        // A fresh restore decides a new template name, then settles.
        const served = yield* provide(
          restoreRelease(
            changed,
            {
              releaseId: ReleaseId.make("r1-aaaaaaa"),
              expectedGeneration: (yield* store.read).record.generation,
            },
            policy
          )
        );
        return {
          landed,
          refused,
          newApplies,
          served,
          declaredTemplates,
          record: (yield* store.read).record,
        };
      })
    );
    expect(result.landed.pendingApply?.operation).toBe("restore");
    expect(errorOf(result.refused)).toMatchObject({
      _tag: "ReleaseTemplateSpecChanged",
      revision: "workspace-api-r1-aaaaaaa-t7",
    });
    expect(result.newApplies).toBe(0);
    expect(result.served.releaseId).toBe(ReleaseId.make("r1-aaaaaaa"));
    expect(result.record.materialized?.template?.revision).not.toBe(
      "workspace-api-r1-aaaaaaa-t7"
    );
    // Cloud Run never saw one revision name declared from two specs.
    const specsByName = new Map<string | undefined, Set<string | undefined>>();
    for (const { revision, specFingerprint } of result.declaredTemplates) {
      specsByName.set(
        revision,
        (specsByName.get(revision) ?? new Set()).add(specFingerprint)
      );
    }
    for (const specs of specsByName.values()) {
      expect(specs.size).toBe(1);
    }
  });

  test("recovery refuses a minted name decided for an older spec that never landed", async () => {
    const changed: WorkspaceStackConfig = {
      ...sandboxConfig,
      capacity: {
        ...sandboxConfig.capacity,
        apiMaxInstances: sandboxConfig.capacity.apiMaxInstances + 1,
      },
    };
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { store, faults, applies, declaredTemplates, provide } =
          yield* setup({ interruptApplyOf: new Set([7]) });
        yield* provide(deliver(shaA, digestA));
        yield* provide(deliver(shaB, digestB));
        faults.failedTemplate = true;
        // The restore mints a name, but its apply dies before the template.
        const interrupted = yield* provide(
          restoreFirst((yield* store.read).record.generation).pipe(Effect.exit)
        );
        faults.failedTemplate = false;
        yield* provide(
          unlockReleaseWriter(
            sandboxConfig,
            fingerprintOf((yield* store.read).record)
          )
        );
        const pending = (yield* store.read).record;
        faults.config = changed;
        const appliesBefore = applies.length;
        const refused = yield* provide(
          recoverRelease(changed, policy).pipe(Effect.exit)
        );
        const newApplies = applies.length - appliesBefore;
        const stillPending = (yield* store.read).record;
        const served = yield* provide(
          restoreRelease(
            changed,
            {
              releaseId: ReleaseId.make("r1-aaaaaaa"),
              expectedGeneration: stillPending.generation,
            },
            policy
          )
        );
        return {
          interrupted,
          pending,
          refused,
          newApplies,
          stillPending,
          served,
          declaredTemplates,
          record: (yield* store.read).record,
        };
      })
    );
    expect(errorOf(result.interrupted)).toMatchObject({ outcome: "unknown" });
    expect(result.pending.materialized?.template?.revision).toBe(
      "workspace-api-r1-aaaaaaa-t7"
    );
    expect(errorOf(result.refused)).toMatchObject({
      _tag: "ReleaseTemplateSpecChanged",
      revision: "workspace-api-r1-aaaaaaa-t7",
    });
    expect(result.newApplies).toBe(0);
    expect(result.stillPending.pendingApply).toEqual(
      result.pending.pendingApply
    );
    expect(result.served.releaseId).toBe(ReleaseId.make("r1-aaaaaaa"));
    expect(
      result.declaredTemplates.map(({ revision }) => revision)
    ).not.toContain("workspace-api-r1-aaaaaaa-t7");
    expect(result.record.materialized?.template?.specFingerprint).toBe(
      apiTemplateSpecFingerprint(changed, digestA)
    );
  });

  test("a name the record and Cloud Run tie to different specs is never re-declared", async () => {
    const changed: WorkspaceStackConfig = {
      ...sandboxConfig,
      capacity: {
        ...sandboxConfig.capacity,
        apiMaxInstances: sandboxConfig.capacity.apiMaxInstances + 1,
      },
    };
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { store, faults, applies, declaredTemplates, provide } =
          yield* setup();
        yield* provide(deliver(shaA, digestA));
        yield* provide(deliver(shaB, digestB));
        // The restore decides its name for the sandbox spec, but the
        // template lands from another spec and the workers never show up.
        faults.failedTemplate = true;
        faults.missingWorkerReads = 100;
        faults.config = changed;
        yield* provide(
          restoreFirst((yield* store.read).record.generation).pipe(Effect.exit)
        );
        faults.failedTemplate = false;
        faults.missingWorkerReads = 0;
        const disagreeing = (yield* store.read).record;
        const appliesBefore = applies.length;
        // Recovery under the spec the record names: Cloud Run disagrees.
        faults.config = undefined;
        const recovered = yield* provide(
          recoverRelease(sandboxConfig, policy).pipe(Effect.exit)
        );
        const newApplies = applies.length - appliesBefore;
        // A restore under the live spec: the record disagrees, so it mints.
        faults.config = changed;
        const served = yield* provide(
          restoreRelease(
            changed,
            {
              releaseId: ReleaseId.make("r1-aaaaaaa"),
              expectedGeneration: (yield* store.read).record.generation,
            },
            policy
          )
        );
        return {
          disagreeing,
          recovered,
          newApplies,
          served,
          declaredTemplates,
          record: (yield* store.read).record,
        };
      })
    );
    const minted = "workspace-api-r1-aaaaaaa-t7";
    expect(result.disagreeing.materialized?.template?.revision).toBe(minted);
    expect(errorOf(result.recovered)).toMatchObject({
      _tag: "ReleaseTemplateSpecChanged",
      revision: minted,
    });
    expect(result.newApplies).toBe(0);
    expect(result.served.releaseId).toBe(ReleaseId.make("r1-aaaaaaa"));
    expect(result.record.materialized?.template?.revision).not.toBe(minted);
    expect(
      result.declaredTemplates.filter(({ revision }) => revision === minted)
    ).toHaveLength(1);
  });
  /** The api max-instances change of the reviewer's capacity change. */
  const capacityChanged: WorkspaceStackConfig = {
    ...sandboxConfig,
    capacity: {
      ...sandboxConfig.capacity,
      apiMaxInstances: sandboxConfig.capacity.apiMaxInstances + 1,
    },
  };

  /** A third release whose candidate lands with the wrong digest. */
  const failCandidateVerification = (
    cloudRun: Effect.Success<ReturnType<typeof setup>>,
    config: WorkspaceStackConfig
  ) =>
    Effect.gen(function* () {
      const { store, faults, provide } = cloudRun;
      faults.resolvedDigest = digestA;
      const failed = yield* provide(
        deliverRelease(config, { sha: shaC, imageDigest: digestC }, policy)
      ).pipe(Effect.exit);
      faults.resolvedDigest = undefined;
      const pending = (yield* store.read).record;
      if (pending.writer !== null) {
        yield* provide(unlockReleaseWriter(config, fingerprintOf(pending)));
      }
      return failed;
    });

  test("restore after a failed candidate never re-declares a displaced minted template", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const cloudRun = yield* setup();
        const { store, faults, declaredTemplates, provide } = cloudRun;
        yield* provide(deliver(shaA, digestA));
        yield* provide(deliver(shaB, digestB));
        faults.config = capacityChanged;
        yield* provide(runStack(capacityChanged, "deploy"));
        const minted = (yield* store.read).record.materialized?.template;
        const failed = yield* failCandidateVerification(
          cloudRun,
          capacityChanged
        );
        // The candidate displaced the minted template and is not ready.
        faults.failedTemplate = true;
        const restored = yield* provide(
          restoreRelease(
            capacityChanged,
            {
              releaseId: ReleaseId.make("r4-bbbbbbb"),
              expectedGeneration: (yield* store.read).record.generation,
            },
            policy
          )
        ).pipe(Effect.exit);
        return {
          minted,
          failed,
          restored,
          declaredTemplates,
          record: (yield* store.read).record,
        };
      })
    );
    expect(errorOf(result.failed)).toMatchObject({
      _tag: "CandidateNotVerified",
    });
    expect(result.minted?.revision).toMatch(/^workspace-api-r4-bbbbbbb-t\d+$/);
    expect(result.restored._tag).toBe("Success");
    expect(result.record.materialized?.template?.revision).toBe(
      `workspace-api-r4-bbbbbbb-t${result.record.generation - 1}`
    );
    expect(
      result.declaredTemplates.filter(
        (entry) => entry.revision === result.minted?.revision
      )
    ).toHaveLength(1);
  });

  test("a plain deploy never re-declares a staged candidate a later rollout displaced", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const cloudRun = yield* setup();
        const { store, faults, declaredTemplates, provide } = cloudRun;
        yield* provide(deliver(shaA, digestA));
        yield* provide(deliver(shaB, digestB));
        const failed = yield* failCandidateVerification(
          cloudRun,
          sandboxConfig
        );
        const staged = (yield* store.read).record.candidate;
        cloudRun.rollOutExternally();
        faults.config = capacityChanged;
        const deployed = yield* provide(
          runStack(capacityChanged, "deploy")
        ).pipe(Effect.exit);
        return {
          failed,
          staged,
          deployed,
          declaredTemplates,
          record: (yield* store.read).record,
        };
      })
    );
    expect(errorOf(result.failed)).toMatchObject({
      _tag: "CandidateNotVerified",
    });
    expect(result.staged?.revision).toBe("workspace-api-r7-ccccccc");
    expect(result.deployed._tag).toBe("Success");
    expect(result.record.candidate).toBeNull();
    // Only the candidate's own verification apply declared its name.
    expect(
      result.declaredTemplates.filter(
        (entry) => entry.revision === "workspace-api-r7-ccccccc"
      )
    ).toHaveLength(1);
    expect(result.declaredTemplates.at(-1)?.revision).toBe(
      `workspace-api-r4-bbbbbbb-t${result.record.generation}`
    );
  });

  test("recovery refuses a pending template name a later rollout displaced", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const cloudRun = yield* setup({
          // Generation 5 is the second release's promotion apply.
          interruptApplyOf: new Set([5]),
        });
        const { store, applies, provide } = cloudRun;
        yield* provide(deliver(shaA, digestA));
        yield* provide(deliver(shaB, digestB).pipe(Effect.exit));
        const pending = (yield* store.read).record;
        yield* provide(
          unlockReleaseWriter(sandboxConfig, fingerprintOf(pending))
        );
        cloudRun.rollOutExternally();
        const appliesBefore = applies.length;
        const recovered = yield* provide(
          recoverRelease(sandboxConfig, policy)
        ).pipe(Effect.exit);
        return { pending, recovered, applied: applies.length - appliesBefore };
      })
    );
    expect(result.pending.pendingApply?.target.revision).toBe(
      "workspace-api-r4-bbbbbbb"
    );
    expect(errorOf(result.recovered)).toMatchObject({
      _tag: "ReleaseTemplateSpecChanged",
      revision: "workspace-api-r4-bbbbbbb",
      liveSpecFingerprint: null,
    });
    expect(result.applied).toBe(0);
  });

  test("a plain run never declares a candidate whose verification apply never started", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { store, plannedTemplates, declaredTemplates, provide } =
          yield* setup({
            // Generation 4 stages the second release's candidate.
            notStartedApplyOf: new Set([4]),
          });
        yield* provide(deliver(shaA, digestA));
        const failed = yield* provide(deliver(shaB, digestB)).pipe(Effect.exit);
        const staged = (yield* store.read).record;
        yield* provide(runStack(sandboxConfig, "plan"));
        const deployed = yield* provide(runStack(sandboxConfig, "deploy")).pipe(
          Effect.exit
        );
        return {
          failed,
          staged,
          deployed,
          plannedTemplates,
          declaredTemplates,
          record: (yield* store.read).record,
        };
      })
    );
    expect(errorOf(result.failed)).toMatchObject({
      _tag: "ReleaseServiceApplyFailed",
      outcome: "not-started",
    });
    expect(result.staged.candidate?.revision).toBe("workspace-api-r4-bbbbbbb");
    expect(result.staged.writer).toBeNull();
    expect(result.deployed._tag).toBe("Success");
    expect(result.record.candidate).toBeNull();
    expect(result.plannedTemplates).toEqual(["workspace-api-r1-aaaaaaa"]);
    expect(
      result.declaredTemplates.map((entry) => entry.revision)
    ).not.toContain("workspace-api-r4-bbbbbbb");
    expect(result.declaredTemplates.at(-1)?.revision).toBe(
      "workspace-api-r1-aaaaaaa"
    );
  });

  test("plan previews the template the following deploy declares", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { store, faults, plannedTemplates, declaredTemplates, provide } =
          yield* setup();
        yield* provide(deliver(shaA, digestA));
        faults.config = capacityChanged;
        const beforePlan = (yield* store.read).record;
        yield* provide(runStack(capacityChanged, "plan"));
        const afterPlan = (yield* store.read).record;
        yield* provide(runStack(capacityChanged, "deploy"));
        return {
          beforePlan,
          afterPlan,
          plannedTemplates,
          deployed: declaredTemplates.at(-1)?.revision,
        };
      })
    );
    expect(result.deployed).toMatch(/^workspace-api-r1-aaaaaaa-t\d+$/);
    expect(result.plannedTemplates).toEqual([result.deployed]);
    // The plan persisted nothing.
    expect({ ...result.afterPlan, writer: null }).toEqual({
      ...result.beforePlan,
      writer: null,
    });
  });
});

describe("worker readback during a rollout", () => {
  test("a worker still rolling out without a URL is retried, not drift", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { store, faults, provide } = yield* setup();
        // One settle attempt reads both workers once.
        faults.unsettledWorkerReads = 2;
        const served = yield* provide(deliver(shaA, digestA));
        return { served, record: (yield* store.read).record };
      })
    );
    expect(result.served.releaseId).toBe(ReleaseId.make("r1-aaaaaaa"));
    expect(result.record.pendingApply).toBeNull();
  });
});

interface StackRun {
  readonly action: StackApplyRequest["action"];
  readonly declaring: ReleaseRecord;
  readonly now: DateTime.Utc;
}

/**
 * Every resource's props as the stack entry declares them from a run's
 * record, with output references (resolved only at apply) as placeholders.
 */
const declaredStackProps = async ({ declaring, now }: StackRun) => {
  const { exit, resources } = await evaluate(
    Effect.gen(function* () {
      yield* declareWorkspaceFoundation(sandboxConfig);
      yield* declareWorkspaceServices(sandboxConfig, declaring, now);
    })
  );
  expect(exit._tag).toBe("Success");
  return Object.fromEntries(
    Object.entries(resources).map(([id, resource]) => [
      id,
      JSON.parse(
        JSON.stringify(resource.Props, (_key, value) =>
          isOutput(value) ? "<output>" : value
        )
      ),
    ])
  );
};

describe("release plan after a release command", () => {
  test("plans no change after deliveries, an interrupted deliver, restore and a plain deploy", async () => {
    const checkpoints = await Effect.runPromise(
      Effect.gen(function* () {
        // The third delivery's staging apply (generation 7) is interrupted.
        const { store, stackRuns, provide } = yield* setup({
          interruptApplyOf: new Set([7]),
        });
        const checkpoints: Array<{
          readonly step: string;
          readonly deploy: StackRun;
          readonly plan: StackRun;
        }> = [];
        /** The last deploy run against the plan that follows it. */
        const planAfter = (step: string) =>
          Effect.gen(function* () {
            const deploy = stackRuns.findLast((run) => run.action === "deploy");
            yield* provide(runStack(sandboxConfig, "plan"));
            const plan = stackRuns.at(-1);
            if (deploy === undefined || plan?.action !== "plan") {
              return yield* Effect.die(new Error(`no stack runs for ${step}`));
            }
            checkpoints.push({ step, deploy, plan });
          });
        const deliver = (sha: GitSha, imageDigest: ImageDigest) =>
          provide(deliverRelease(sandboxConfig, { sha, imageDigest }, policy));

        const first = yield* deliver(shaA, digestA);
        yield* planAfter("deliver v1");
        yield* deliver(shaB, digestB);
        yield* planAfter("deliver v2");

        const interrupted = yield* deliver(shaC, digestC).pipe(Effect.exit);
        expect(errorOf(interrupted)).toMatchObject({
          _tag: "ReleaseServiceApplyFailed",
          generation: 7,
          outcome: "unknown",
        });
        const { writer } = (yield* store.read).record;
        yield* provide(
          unlockReleaseWriter(
            sandboxConfig,
            writer === null ? "" : writerFingerprint(writer.holderDigest)
          )
        );
        expect(yield* provide(recoverRelease(sandboxConfig, policy))).toBe(
          null
        );
        yield* deliver(shaC, digestC);
        yield* planAfter("recovery deliver v3");
        // Two older releases are now tagged, in a different record order
        // from the one the traffic apply declared.
        expect((yield* store.read).record.compatible).toHaveLength(2);

        const { record } = yield* store.read;
        yield* provide(
          restoreRelease(
            sandboxConfig,
            {
              releaseId: first.releaseId,
              expectedGeneration: record.generation,
            },
            policy
          )
        );
        yield* planAfter("restore v1");

        // What `release deploy` runs after the state snapshot is restored.
        yield* provide(runStack(sandboxConfig, "deploy"));
        yield* planAfter("plain deploy");
        return checkpoints;
      })
    );

    expect(checkpoints.map((checkpoint) => checkpoint.step)).toEqual([
      "deliver v1",
      "deliver v2",
      "recovery deliver v3",
      "restore v1",
      "plain deploy",
    ]);
    for (const { step, deploy, plan } of checkpoints) {
      const applied = apiServiceProps(
        sandboxConfig,
        deploy.declaring,
        deploy.now
      );
      const planned = apiServiceProps(sandboxConfig, plan.declaring, plan.now);
      expect({ step, planned }).toEqual({ step, planned: applied });
      if (applied === undefined || planned === undefined) {
        throw new Error(`${step} declared no API service`);
      }
      // Alchemy's own comparison for a provider diff that defers to props.
      expect({ step, changed: havePropsChanged(applied, planned) }).toEqual({
        step,
        changed: false,
      });
      const deployedStack = await declaredStackProps(deploy);
      // The whole stack: three private services, no edge.
      expect(Object.keys(deployedStack)).toEqual(
        expect.arrayContaining([
          "WorkspaceApi",
          "WorkspaceTasksWorker",
          "WorkspaceSchedulerWorker",
          "FrontendApiInvoker",
          "DeployerApiInvoker",
        ])
      );
      expect({ step, stack: await declaredStackProps(plan) }).toEqual({
        step,
        stack: deployedStack,
      });
    }
  });
});

describe("coordinated release", () => {
  test("verifies the tagged candidate while the baseline stays live", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { provide } = yield* setup();
        yield* provide(
          deliverRelease(
            sandboxConfig,
            { sha: shaA, imageDigest: digestA },
            policy
          )
        );
        const baseline = yield* provide(releaseBaseline);
        const staged = yield* provide(
          stageRelease(
            sandboxConfig,
            {
              sha: shaB,
              imageDigest: digestB,
              expectedGeneration: baseline.generation,
            },
            policy
          )
        );
        expect(staged.candidateUrl).toContain("---workspace-api.example.test");
        const during = yield* provide(releaseBaseline);
        expect(during.active?.releaseId).toBe(baseline.active?.releaseId);
        expect(during.readback).toEqual(baseline.readback);
        yield* provide(
          promoteRelease(
            sandboxConfig,
            {
              releaseId: staged.releaseId,
              expectedGeneration: staged.generation,
            },
            policy
          )
        );
        yield* provide(
          restoreCoordinatedRelease(sandboxConfig, { baseline, staged }, policy)
        );
        const restored = yield* provide(releaseBaseline);
        expect(restored.active?.releaseId).toBe(baseline.active?.releaseId);
      })
    );
  });

  test("creates the webhooks service at cutover and a restore to a baseline without it removes it", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { provide, faults } = yield* setup();
        yield* provide(
          deliverRelease(
            sandboxConfig,
            { sha: shaA, imageDigest: digestA },
            policy
          )
        );
        // The live stack predates the webhooks service.
        faults.webhooksAbsent = true;
        const baseline = yield* provide(releaseBaseline);
        expect(baseline.webhooksPresent).toBe(false);
        expect(baseline.active?.imageDigest).toBe(digestA);
        const staged = yield* provide(
          stageRelease(
            sandboxConfig,
            {
              sha: shaB,
              imageDigest: digestB,
              expectedGeneration: baseline.generation,
            },
            policy
          )
        );
        // Staging the candidate leaves the webhooks service uncreated.
        expect(faults.webhooksAbsent).toBe(true);
        yield* provide(
          promoteRelease(
            sandboxConfig,
            {
              releaseId: staged.releaseId,
              expectedGeneration: staged.generation,
            },
            policy
          )
        );
        expect(faults.webhooksAbsent).toBe(false);

        yield* provide(
          restoreCoordinatedRelease(sandboxConfig, { baseline, staged }, policy)
        );
        const restored = yield* provide(releaseBaseline);
        expect(restored.active?.releaseId).toBe(baseline.active?.releaseId);
        expect(restored.webhooksPresent).toBe(false);
      })
    );
  });

  test("stages the first image without a service and restores verified absence after promotion", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { provide, applies } = yield* setup();
        const baseline = yield* provide(releaseBaseline);
        const staged = yield* provide(
          stageRelease(
            sandboxConfig,
            {
              sha: shaA,
              imageDigest: digestA,
              expectedGeneration: baseline.generation,
            },
            policy
          )
        );
        expect(staged.candidateUrl).toBeNull();
        expect(applies).toEqual([]);

        const promoted = yield* provide(
          promoteRelease(
            sandboxConfig,
            {
              releaseId: staged.releaseId,
              expectedGeneration: staged.generation,
            },
            policy
          )
        );
        expect(promoted.releaseId).toBe(staged.releaseId);

        yield* provide(
          restoreCoordinatedRelease(sandboxConfig, { baseline, staged }, policy)
        );
        const restored = yield* provide(releaseBaseline);
        expect(restored.active).toBeNull();
        expect(restored.readback.every(({ traffic }) => traffic === null)).toBe(
          true
        );
        expect(applies).toEqual([2, 2]);
      })
    );
  });
});

/**
 * One coordinated release of B over a live A, up to its promotion. Tests
 * then fail the promotion and run the workflow's own restore.
 */
const failedCutover = (options: FakeCloudRunOptions) =>
  Effect.gen(function* () {
    const harness = yield* setup(options);
    const { provide, store } = harness;
    yield* provide(
      deliverRelease(sandboxConfig, { sha: shaA, imageDigest: digestA }, policy)
    );
    const baseline = yield* provide(releaseBaseline);
    const staged = yield* provide(
      stageRelease(
        sandboxConfig,
        {
          sha: shaB,
          imageDigest: digestB,
          expectedGeneration: baseline.generation,
        },
        policy
      )
    );
    const promotion = yield* provide(
      promoteRelease(
        sandboxConfig,
        { releaseId: staged.releaseId, expectedGeneration: staged.generation },
        policy
      ).pipe(Effect.exit)
    );
    const rollback = provide(
      restoreCoordinatedRelease(sandboxConfig, { baseline, staged }, policy)
    );
    return {
      ...harness,
      baseline,
      staged,
      promotion,
      rollback,
      record: store.read.pipe(Effect.map(({ record }) => record)),
    };
  });

// The first delivery ends at generation 3 and staging B writes 4, so the
// promotion's apply runs at 5 and the workflow's restore at 6.
const promotionGeneration = 5;
const rollbackGeneration = 6;

describe("a promotion that fails while planning", () => {
  test("changes nothing, frees the lock and lets the next release start", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const cutover = yield* failedCutover({
          failPlanOf: new Set([promotionGeneration]),
        });
        expect(errorOf(cutover.promotion)).toMatchObject({
          _tag: "ReleaseServiceApplyFailed",
          outcome: "not-started",
        });
        expect(yield* cutover.record).toMatchObject({
          writer: null,
          pendingApply: null,
          active: { releaseId: cutover.baseline.active?.releaseId },
        });
        const next = yield* cutover.provide(releaseBaseline);
        expect(next.readback).toEqual(cutover.baseline.readback);
        const restaged = yield* cutover.provide(
          stageRelease(
            sandboxConfig,
            {
              sha: shaC,
              imageDigest: digestC,
              expectedGeneration: next.generation,
            },
            policy
          )
        );
        const promoted = yield* cutover.provide(
          promoteRelease(
            sandboxConfig,
            {
              releaseId: restaged.releaseId,
              expectedGeneration: restaged.generation,
            },
            policy
          )
        );
        expect(promoted.imageDigest).toBe(digestC);
      })
    ));

  test("is rolled back by proving the baseline still serves, without a deploy", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const cutover = yield* failedCutover({
          failPlanOf: new Set([promotionGeneration]),
        });
        const before = [...cutover.applies];
        const restored = yield* cutover.rollback;
        expect(restored?.releaseId).toBe(cutover.baseline.active?.releaseId);
        expect(cutover.applies).toEqual(before);
        expect((yield* cutover.record).writer).toBeNull();
      })
    ));

  test("still restores when the live services differ from the baseline", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const cutover = yield* failedCutover({
          failPlanOf: new Set([promotionGeneration]),
        });
        cutover.faults.webhooksAbsent = true;
        const before = cutover.applies.length;
        yield* cutover.rollback;
        expect(cutover.applies.length).toBe(before + 1);
        const live = yield* cutover.provide(releaseBaseline);
        expect(live.webhooksPresent).toBe(true);
      })
    ));
});

describe("a promotion that fails while applying", () => {
  const interrupted = new Set([promotionGeneration]);

  test("is rolled back by the workflow without a manual unlock", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const cutover = yield* failedCutover({ interruptApplyOf: interrupted });
        expect((yield* cutover.record).writer).toMatchObject({
          operation: "promote",
          state: "in-doubt",
        });
        const restored = yield* cutover.rollback;
        expect(restored?.releaseId).toBe(cutover.baseline.active?.releaseId);
        expect(yield* cutover.record).toMatchObject({
          writer: null,
          pendingApply: null,
        });
        const live = yield* cutover.provide(releaseBaseline);
        expect(live.active?.imageDigest).toBe(digestA);
      })
    ));

  test("is rolled back only once its last rollout has ended", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const cutover = yield* failedCutover({ interruptApplyOf: interrupted });
        cutover.faults.reconciling = true;
        const early = yield* Effect.exit(cutover.rollback);
        expect(errorOf(early)).toMatchObject({
          _tag: "ReleaseServicesReconciling",
        });
        expect((yield* cutover.record).writer).toMatchObject({
          operation: "promote",
          state: "in-doubt",
        });
        cutover.faults.reconciling = false;
        cutover.faults.reconcilingReads = 1;
        yield* cutover.rollback;
        expect((yield* cutover.record).writer).toBeNull();
      })
    ));

  test("is rolled back once a killed deploy's state lease has expired", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const cutover = yield* failedCutover({ interruptApplyOf: interrupted });
        cutover.faults.leasedPlans = 3;
        yield* cutover.rollback;
        expect((yield* cutover.record).writer).toBeNull();
      })
    ));

  test("stays locked while its holder may still be running", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const cutover = yield* failedCutover({ interruptApplyOf: interrupted });
        const { record, version } = yield* cutover.store.read;
        if (record.writer === null) {
          throw new Error("expected a lock");
        }
        yield* cutover.store.write(
          { ...record, writer: { ...record.writer, state: "held" } },
          version
        );
        const before = [...cutover.applies];
        const refused = yield* Effect.exit(cutover.rollback);
        expect(errorOf(refused)).toMatchObject({
          _tag: "ReleaseWriterBusy",
          state: "held",
        });
        expect(cutover.applies).toEqual(before);
        expect((yield* cutover.record).writer?.state).toBe("held");
      })
    ));

  test("keeps every other writer out", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const cutover = yield* failedCutover({ interruptApplyOf: interrupted });
        const { provide, baseline, staged } = cutover;
        const generation = (yield* cutover.record).generation;
        const attempts = [
          provide(
            restoreRelease(
              sandboxConfig,
              {
                releaseId: ReleaseId.make("r1-aaaaaaa"),
                expectedGeneration: generation,
              },
              policy
            )
          ).pipe(Effect.exit),
          provide(recoverRelease(sandboxConfig, policy)).pipe(Effect.exit),
          provide(applyReleaseFoundation(sandboxConfig)).pipe(Effect.exit),
          // Evidence of another release is no claim to this one's lock.
          provide(
            restoreCoordinatedRelease(
              sandboxConfig,
              {
                baseline,
                staged: { ...staged, releaseId: ReleaseId.make("r4-ccccccc") },
              },
              policy
            )
          ).pipe(Effect.exit),
        ];
        for (const attempt of attempts) {
          const refused = yield* attempt;
          expect(errorOf(refused)).toMatchObject({
            _tag: "ReleaseWriterBusy",
          });
        }
      })
    ));

  test("a lock another operation left in doubt is never taken over", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const cutover = yield* failedCutover({ interruptApplyOf: interrupted });
        const { record, version } = yield* cutover.store.read;
        if (record.writer === null) {
          throw new Error("expected a lock");
        }
        yield* cutover.store.write(
          { ...record, writer: { ...record.writer, operation: "restore" } },
          version
        );
        const refused = yield* Effect.exit(cutover.rollback);
        expect(errorOf(refused)).toMatchObject({ _tag: "ReleaseWriterBusy" });
      })
    ));

  test.each([
    ["planning", { failPlanOf: new Set([rollbackGeneration]) }],
    [
      "applying",
      {
        interruptApplyOf: new Set([promotionGeneration, rollbackGeneration]),
      },
    ],
  ])("stays in doubt when its rollback fails while %s", (_phase, faults) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const cutover = yield* failedCutover({
          interruptApplyOf: interrupted,
          ...faults,
        });
        expect(Exit.isFailure(yield* Effect.exit(cutover.rollback))).toBe(true);
        expect((yield* cutover.record).writer).toMatchObject({
          operation: "restore",
          state: "in-doubt",
        });
      })
    )
  );

  test("stays in doubt until readback shows the baseline serving", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const cutover = yield* failedCutover({ interruptApplyOf: interrupted });
        cutover.faults.splitTraffic = true;
        expect(errorOf(yield* Effect.exit(cutover.rollback))).toMatchObject({
          _tag: "ReleaseApplyNotObserved",
        });
        expect((yield* cutover.record).writer?.state).toBe("in-doubt");
      })
    ));

  test("a first release is rolled back to no services", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const interruptApplyOf = new Set([2]);
        const { provide, store } = yield* setup({ interruptApplyOf });
        const baseline = yield* provide(releaseBaseline);
        const staged = yield* provide(
          stageRelease(
            sandboxConfig,
            { sha: shaA, imageDigest: digestA, expectedGeneration: 0 },
            policy
          )
        );
        const promotion = yield* provide(
          promoteRelease(
            sandboxConfig,
            {
              releaseId: staged.releaseId,
              expectedGeneration: staged.generation,
            },
            policy
          ).pipe(Effect.exit)
        );
        expect(Exit.isFailure(promotion)).toBe(true);
        // The rollback removes the services at the promotion's generation.
        interruptApplyOf.clear();
        yield* provide(
          restoreCoordinatedRelease(sandboxConfig, { baseline, staged }, policy)
        );
        expect((yield* store.read).record).toMatchObject({
          writer: null,
          active: null,
          pendingApply: null,
          candidate: null,
        });
      })
    ));
});

/**
 * Runs the release commands as the workflow does: each writes the JSON the
 * next one reads. Waits between attempts take no time.
 */
const commandLine = (
  harness: Effect.Success<ReturnType<typeof setup>>,
  directory: string
) =>
  Effect.fn("ReleaseDeliveryTest.command")(function* (
    args: ReadonlyArray<string>,
    file = "output.json"
  ) {
    const output: Array<string> = [];
    const clock = yield* Clock.Clock;
    const exit = yield* harness
      .provide(
        Command.runWith(releaseCommand, { version: "0.0.0" })(args).pipe(
          Effect.provideService(ReleaseStack, sandboxConfig),
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (...lines: ReadonlyArray<unknown>) => {
              output.push(lines.join(" "));
            },
          } satisfies Console.Console),
          Effect.provideService(Clock.Clock, {
            currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
            currentTimeMillis: clock.currentTimeMillis,
            currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
            currentTimeNanos: clock.currentTimeNanos,
            monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
            monotonicTimeNanos: clock.monotonicTimeNanos,
            sleep: () => Effect.void,
          }),
          Effect.provide(BunServices.layer)
        )
      )
      .pipe(Effect.exit);
    const path = join(directory, file);
    yield* Effect.promise(() => Bun.write(path, output.join("\n")));
    return { exit, path };
  });

/**
 * A promotion of `sha` that goes live, up to where the workflow either
 * confirms its checks or rolls it back, all through the real release commands.
 */
const settledCutover = Effect.fn("ReleaseDeliveryTest.settledCutover")(
  function* (
    harness: Effect.Success<ReturnType<typeof setup>>,
    directory: string,
    { sha, imageDigest }: { sha: GitSha; imageDigest: ImageDigest }
  ) {
    const run = commandLine(harness, directory);
    const { record } = yield* harness.store.read;
    const baseline = yield* run(["baseline"], "baseline.json");
    const staged = yield* run(
      [
        "stage",
        "--sha",
        sha,
        "--image-digest",
        imageDigest,
        "--expected-generation",
        String(record.generation),
      ],
      "staged.json"
    );
    const { candidate, generation } = (yield* harness.store.read).record;
    const promoted = yield* run([
      "promote",
      "--release-id",
      candidate?.releaseId ?? "",
      "--expected-generation",
      String(generation),
    ]);
    expect(Exit.isSuccess(promoted.exit)).toBe(true);
    return {
      run,
      record: harness.store.read.pipe(Effect.map(({ record }) => record)),
      promoted: (yield* harness.store.read).record,
      confirm: run(["confirm", "--release-id", candidate?.releaseId ?? ""]),
      rollback: run([
        "restore",
        "--baseline",
        baseline.path,
        "--staged",
        staged.path,
      ]),
    };
  }
);

const inScratchDirectory = async <A, E>(
  run: (directory: string) => Effect.Effect<A, E>
) => {
  const directory = await mkdtemp(join(tmpdir(), "workspace-release-"));
  try {
    return await Effect.runPromise(run(directory));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

describe("a rollback after the release went live and a later check failed", () => {
  const releaseB = { sha: shaB, imageDigest: digestB };

  test("that fails while planning refuses the next release until recover finishes it", () =>
    inScratchDirectory((directory) =>
      Effect.gen(function* () {
        const failPlanOf = new Set<number>();
        const harness = yield* setup({ failPlanOf });
        yield* harness.provide(deliver(shaA, digestA));
        const cutover = yield* settledCutover(harness, directory, releaseB);
        failPlanOf.add(cutover.promoted.generation + 1);
        const failed = yield* cutover.rollback;
        expect(errorOf(failed.exit)).toMatchObject({
          _tag: "ReleaseServiceApplyFailed",
          outcome: "not-started",
        });
        // The release that failed its checks still serves, so nothing may
        // take it for a good one.
        expect(yield* cutover.record).toMatchObject({
          writer: null,
          active: { imageDigest: digestA },
          pendingApply: {
            operation: "restore",
            target: { imageDigest: digestA },
          },
        });
        const next = yield* cutover.run(["baseline"]);
        expect(errorOf(next.exit)).toMatchObject({
          _tag: "ReleaseApplyPending",
        });

        failPlanOf.clear();
        const recovered = yield* cutover.run(["recover"]);
        expect(Exit.isSuccess(recovered.exit)).toBe(true);
        const after = yield* harness.provide(releaseBaseline);
        expect(after.active?.imageDigest).toBe(digestA);
        expect(
          after.readback.map(({ traffic }) => traffic?.servingImageDigest)
        ).toEqual([digestA, digestA, digestA, digestA]);
      })
    ));

  test("retries a plan that fails once", () =>
    inScratchDirectory((directory) =>
      Effect.gen(function* () {
        const harness = yield* setup();
        yield* harness.provide(deliver(shaA, digestA));
        const cutover = yield* settledCutover(harness, directory, releaseB);
        harness.faults.leasedPlans = 1;
        const restored = yield* cutover.rollback;
        expect(Exit.isSuccess(restored.exit)).toBe(true);
        expect(yield* cutover.record).toMatchObject({
          writer: null,
          pendingApply: null,
          active: { imageDigest: digestA },
        });
      })
    ));

  test("that fails before it is recorded leaves the release unverified", () =>
    inScratchDirectory((directory) =>
      Effect.gen(function* () {
        const harness = yield* setup();
        yield* harness.provide(deliver(shaA, digestA));
        const cutover = yield* settledCutover(harness, directory, releaseB);
        harness.registry.pins.clear();
        harness.registry.missing.add(digestA);
        const failed = yield* cutover.rollback;
        expect(errorOf(failed.exit)).toMatchObject({
          _tag: "ReleaseImageMissing",
        });
        expect(yield* cutover.record).toEqual(cutover.promoted);
        const next = yield* cutover.run(["baseline"]);
        expect(errorOf(next.exit)).toMatchObject({
          _tag: "ReleaseApplyPending",
          unverified: true,
        });
      })
    ));

  test("that fails before it is recorded locks releases once the checks were recorded", () =>
    inScratchDirectory((directory) =>
      Effect.gen(function* () {
        const harness = yield* setup();
        yield* harness.provide(deliver(shaA, digestA));
        const cutover = yield* settledCutover(harness, directory, releaseB);
        // The workflow was cancelled right after it recorded the checks.
        expect(Exit.isSuccess((yield* cutover.confirm).exit)).toBe(true);
        harness.registry.pins.clear();
        harness.registry.missing.add(digestA);
        yield* cutover.rollback;
        expect(yield* cutover.record).toMatchObject({
          active: { imageDigest: digestB },
          pendingApply: null,
          writer: { operation: "restore", state: "in-doubt" },
        });
        const next = yield* cutover.run(["baseline"]);
        expect(errorOf(next.exit)).toMatchObject({ _tag: "ReleaseWriterBusy" });
      })
    ));

  test("of a first release refuses the next one until the rollback runs again", () =>
    inScratchDirectory((directory) =>
      Effect.gen(function* () {
        const failPlanOf = new Set<number>();
        const harness = yield* setup({ failPlanOf });
        const cutover = yield* settledCutover(harness, directory, releaseB);
        // Removing the services has no traffic change to record.
        failPlanOf.add(cutover.promoted.generation);
        const failed = yield* cutover.rollback;
        expect(errorOf(failed.exit)).toMatchObject({ outcome: "not-started" });
        expect((yield* cutover.record).writer).toBeNull();
        const next = yield* cutover.run(["baseline"]);
        expect(errorOf(next.exit)).toMatchObject({
          _tag: "ReleaseApplyPending",
          unverified: true,
        });

        failPlanOf.clear();
        const again = yield* cutover.rollback;
        expect(Exit.isSuccess(again.exit)).toBe(true);
        expect(yield* cutover.record).toMatchObject({
          writer: null,
          active: null,
          pendingApply: null,
        });
      })
    ));

  test("chosen by an operator stays pending when its plan fails", () =>
    inScratchDirectory((directory) =>
      Effect.gen(function* () {
        const failPlanOf = new Set<number>();
        const harness = yield* setup({ failPlanOf });
        yield* harness.provide(deliver(shaA, digestA));
        const cutover = yield* settledCutover(harness, directory, releaseB);
        failPlanOf.add(cutover.promoted.generation + 1);
        yield* cutover.run([
          "restore",
          "--release-id",
          cutover.promoted.active?.releaseId ?? "",
          "--expected-generation",
          String(cutover.promoted.generation),
        ]);
        expect(yield* cutover.record).toMatchObject({
          writer: null,
          pendingApply: { operation: "restore" },
        });
      })
    ));
});

describe("a release whose checks never finished", () => {
  const releaseB = { sha: shaB, imageDigest: digestB };
  /** B live over a good A; the runner is lost before any check finishes. */
  const unverifiedB = Effect.fn("ReleaseDeliveryTest.unverifiedB")(function* (
    directory: string,
    options?: FakeCloudRunOptions
  ) {
    const harness = yield* setup(options);
    yield* harness.provide(deliver(shaA, digestA));
    return {
      ...harness,
      ...(yield* settledCutover(harness, directory, releaseB)),
    };
  });

  test("is never the release the next one would return to", () =>
    inScratchDirectory((directory) =>
      Effect.gen(function* () {
        const cutover = yield* unverifiedB(directory);
        const deploys = [...cutover.applies];
        const generation = String(cutover.promoted.generation);
        for (const command of [
          ["baseline"],
          ["deploy"],
          [
            ...["stage", "--sha", shaC, "--image-digest", digestC],
            ...["--expected-generation", generation],
          ],
        ]) {
          const next = yield* cutover.run(command);
          expect(Exit.isFailure(next.exit), command[0]).toBe(true);
        }
        expect(errorOf((yield* cutover.run(["baseline"])).exit)).toMatchObject({
          _tag: "ReleaseApplyPending",
          unverified: true,
        });
        expect(cutover.applies).toEqual(deploys);
        expect(yield* cutover.record).toMatchObject({
          writer: null,
          active: { imageDigest: digestA },
        });
      })
    ));

  test("becomes the release to return to once its checks are recorded", () =>
    inScratchDirectory((directory) =>
      Effect.gen(function* () {
        const cutover = yield* unverifiedB(directory);
        expect(Exit.isSuccess((yield* cutover.confirm).exit)).toBe(true);
        const next = yield* cutover.provide(releaseBaseline);
        expect(next.active?.imageDigest).toBe(digestB);
        expect((yield* cutover.record).previous?.imageDigest).toBe(digestA);
        // The workflow can still undo it if it was cancelled just then.
        yield* cutover.rollback;
        const restored = yield* cutover.provide(releaseBaseline);
        expect(restored.active?.imageDigest).toBe(digestA);
      })
    ));

  test("is not confirmed while a writer works or once it stopped serving", () =>
    inScratchDirectory((directory) =>
      Effect.gen(function* () {
        const cutover = yield* unverifiedB(directory);
        const locked = yield* cutover
          .provide(
            cutover.confirm.pipe(withReleaseWriter(sandboxConfig, "restore"))
          )
          .pipe(Effect.map(({ exit }) => errorOf(exit)));
        expect(locked).toMatchObject({ _tag: "ReleaseCheckResultUnrecorded" });
        cutover.faults.webhooksAbsent = true;
        expect(errorOf((yield* cutover.confirm).exit)).toMatchObject({
          _tag: "ReleaseNoLongerServes",
        });
        expect(yield* cutover.record).toEqual(cutover.promoted);
      })
    ));

  test("is confirmed once a long outage of the store or of Cloud Run ends", () =>
    inScratchDirectory((directory) =>
      Effect.gen(function* () {
        for (const service of ["store", "readback"] as const) {
          const cutover = yield* unverifiedB(directory);
          cutover.outages[service] = 12;
          const confirmed = yield* cutover.confirm;
          expect(Exit.isSuccess(confirmed.exit), service).toBe(true);
          expect((yield* cutover.record).active?.imageDigest).toBe(digestB);
        }
      })
    ));

  test("is confirmed when its write landed but every answer was lost", () =>
    inScratchDirectory((directory) =>
      Effect.gen(function* () {
        const cutover = yield* unverifiedB(directory);
        cutover.outages.lostAnswers = 1;
        expect(Exit.isSuccess((yield* cutover.confirm).exit)).toBe(true);
        const recorded = yield* cutover.store.read;
        // Confirming it once more changes nothing.
        expect(Exit.isSuccess((yield* cutover.confirm).exit)).toBe(true);
        expect(yield* cutover.store.read).toEqual(recorded);
        // Unless it stopped serving since.
        cutover.faults.webhooksAbsent = true;
        expect(errorOf((yield* cutover.confirm).exit)).toMatchObject({
          _tag: "ReleaseNoLongerServes",
        });
      })
    ));

  test("stays live and refused when the outage never ends", () =>
    inScratchDirectory((directory) =>
      Effect.gen(function* () {
        for (const service of ["store", "readback"] as const) {
          const cutover = yield* unverifiedB(directory);
          const deploys = [...cutover.applies];
          cutover.outages[service] = Number.POSITIVE_INFINITY;
          expect(errorOf((yield* cutover.confirm).exit)).toMatchObject({
            _tag: "ReleaseCheckResultUnrecorded",
          });
          cutover.outages[service] = 0;
          expect(yield* cutover.record).toEqual(cutover.promoted);
          expect(cutover.applies).toEqual(deploys);
          expect(
            errorOf((yield* cutover.run(["baseline"])).exit)
          ).toMatchObject({ unverified: true });
        }
      })
    ));

  test("is reported as gone when someone restored Cloud Run, whose rollback then has nothing left to do", () =>
    inScratchDirectory((directory) =>
      Effect.gen(function* () {
        const cutover = yield* unverifiedB(directory);
        yield* cutover.run([
          "restore",
          "--release-id",
          cutover.promoted.active?.releaseId ?? "",
          "--expected-generation",
          String(cutover.promoted.generation),
        ]);
        const failed = errorOf((yield* cutover.confirm).exit);
        expect(failed).toMatchObject({ _tag: "ReleaseNoLongerServes" });
        // The workflow reads this exit code to return Vercel as well.
        expect(Runtime.getErrorExitCode(failed)).toBe(3);
        const deploys = [...cutover.applies];
        const rollback = yield* cutover.rollback;
        expect(Exit.isSuccess(rollback.exit)).toBe(true);
        expect(cutover.applies).toEqual(deploys);
        // It proves that the baseline serves; it never assumes it.
        cutover.faults.webhooksAbsent = true;
        expect(errorOf((yield* cutover.rollback).exit)).toMatchObject({
          _tag: "CoordinatedReleaseState",
        });
        expect(cutover.applies).toEqual(deploys);
      })
    ));

  test("stays unverified when its interrupted promotion is recovered", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const interruptApplyOf = new Set([promotionGeneration]);
        const cutover = yield* failedCutover({ interruptApplyOf });
        const { writer } = yield* cutover.record;
        interruptApplyOf.clear();
        yield* cutover.provide(
          unlockReleaseWriter(
            sandboxConfig,
            writer === null ? "" : writerFingerprint(writer.holderDigest)
          )
        );
        yield* cutover.provide(recoverRelease(sandboxConfig, policy));
        const next = yield* cutover.provide(releaseBaseline).pipe(Effect.exit);
        expect(errorOf(next)).toMatchObject({ unverified: true });
      })
    ));

  test("is rolled back to the good release when its own rollback was killed", () =>
    inScratchDirectory((directory) =>
      Effect.gen(function* () {
        const interruptApplyOf = new Set<number>();
        const cutover = yield* unverifiedB(directory, { interruptApplyOf });
        interruptApplyOf.add(cutover.promoted.generation + 1);
        yield* cutover.rollback;
        const { writer } = yield* cutover.record;
        expect(writer?.state).toBe("in-doubt");
        interruptApplyOf.clear();
        yield* cutover.run([
          "unlock",
          "--holder",
          writer === null ? "" : writerFingerprint(writer.holderDigest),
        ]);
        expect(errorOf((yield* cutover.run(["baseline"])).exit)).toMatchObject({
          _tag: "ReleaseApplyPending",
        });
        yield* cutover.run(["recover"]);
        const next = yield* cutover.provide(releaseBaseline);
        expect(next.active?.imageDigest).toBe(digestA);
      })
    ));

  test("stays refused, and can be kept, when the good release's revision is gone", () =>
    inScratchDirectory((directory) =>
      Effect.gen(function* () {
        const cutover = yield* unverifiedB(directory);
        const { active } = cutover.promoted;
        cutover.faults.goneRevisions = new Set([active?.revision ?? ""]);
        const deploys = [...cutover.applies];
        const failed = yield* cutover.rollback;
        expect(errorOf(failed.exit)).toMatchObject({
          _tag: "ReleaseRevisionGone",
          releaseId: active?.releaseId,
        });
        // Nothing moved, nothing is locked, and B is still unverified.
        expect(cutover.applies).toEqual(deploys);
        expect(yield* cutover.record).toEqual(cutover.promoted);
        expect(Exit.isSuccess((yield* cutover.confirm).exit)).toBe(true);
      })
    ));

  test("can be returned to when the restore that undid it never finishes", () =>
    inScratchDirectory((directory) =>
      Effect.gen(function* () {
        const failPlanOf = new Set<number>();
        const cutover = yield* unverifiedB(directory, { failPlanOf });
        failPlanOf.add(cutover.promoted.generation + 1);
        yield* cutover.rollback;
        const stuck = yield* cutover.record;
        const back = yield* cutover.run([
          "restore",
          "--release-id",
          stuck.pendingApply?.undoes?.releaseId ?? "",
          "--expected-generation",
          String(stuck.generation),
        ]);
        expect(Exit.isSuccess(back.exit)).toBe(true);
        expect(errorOf((yield* cutover.run(["baseline"])).exit)).toMatchObject({
          unverified: true,
        });
        yield* cutover.confirm;
        const next = yield* cutover.provide(releaseBaseline);
        expect(next.active?.imageDigest).toBe(digestB);
      })
    ));

  test("is never followed by a second one that would return to it", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { provide, store } = yield* setup();
        // Only a first release may be replaced while unverified: nothing good
        // has served yet, and nothing good is on record afterwards either.
        yield* provide(
          deliverUnverified(
            sandboxConfig,
            { sha: shaA, imageDigest: digestA },
            policy
          )
        );
        const second = yield* provide(
          deliverUnverified(sandboxConfig, releaseB, policy)
        );
        expect((yield* store.read).record).toMatchObject({
          active: null,
          previous: null,
          pendingApply: { target: { releaseId: second.releaseId } },
        });
        yield* provide(confirmRelease(sandboxConfig, second.releaseId, policy));
        const third = { sha: shaC, imageDigest: digestC };
        yield* provide(deliverUnverified(sandboxConfig, third, policy));
        const fourth = yield* provide(
          deliverUnverified(sandboxConfig, third, policy)
        ).pipe(Effect.exit);
        expect(errorOf(fourth)).toMatchObject({ unverified: true });
        expect((yield* store.read).record.active?.imageDigest).toBe(digestB);
      })
    ));
});

describe("a promotion refused before it was decided", () => {
  test("is rolled back by proving the baseline still serves, even when no plan works", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { provide, store, applies, faults } = yield* setup();
        yield* provide(deliver(shaA, digestA));
        const baseline = yield* provide(releaseBaseline);
        const staged = yield* provide(
          stageRelease(
            sandboxConfig,
            {
              sha: shaB,
              imageDigest: digestB,
              expectedGeneration: baseline.generation,
            },
            policy
          )
        );
        const before = [...applies];
        faults.leasedPlans = 100;
        yield* provide(
          restoreCoordinatedRelease(sandboxConfig, { baseline, staged }, policy)
        );
        expect(applies).toEqual(before);
        expect((yield* store.read).record).toMatchObject({
          writer: null,
          pendingApply: null,
        });
      })
    ));
});

describe("a stage that fails while planning", () => {
  test("frees the lock and leaves the next release a clean baseline", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        // The candidate's own plan, at the generation staging B writes.
        const { provide, store } = yield* setup({ failPlanOf: new Set([4]) });
        yield* provide(
          deliverRelease(
            sandboxConfig,
            { sha: shaA, imageDigest: digestA },
            policy
          )
        );
        const failed = yield* provide(
          stageRelease(
            sandboxConfig,
            { sha: shaB, imageDigest: digestB, expectedGeneration: 3 },
            policy
          ).pipe(Effect.exit)
        );
        expect(errorOf(failed)).toMatchObject({ outcome: "not-started" });
        expect((yield* store.read).record.writer).toBeNull();
        const next = yield* provide(releaseBaseline);
        expect(next.active?.releaseId).toBe(ReleaseId.make("r1-aaaaaaa"));
      })
    ));
});

describe("rollback image pins", () => {
  /** A stage serving B with A as its rollback target, both pinned. */
  const servingB = Effect.gen(function* () {
    const fixture = yield* setup();
    for (const [sha, imageDigest] of [
      [shaA, digestA],
      [shaB, digestB],
    ] as const) {
      yield* fixture.provide(
        deliverRelease(sandboxConfig, { sha, imageDigest }, policy)
      );
    }
    expect(fixture.registry.pinned()).toEqual([digestA, digestB]);
    fixture.events.length = 0;
    return fixture;
  });

  /** Warnings the effect logs, beside its exit. */
  const withWarnings = <A, E, R>(effect: Effect.Effect<A, E, R>) => {
    const warnings: Array<string> = [];
    const logger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn") {
        warnings.push([message].flat().join(" "));
      }
    });
    return effect.pipe(
      Effect.exit,
      Effect.provide(Logger.layer([logger])),
      Effect.map((exit) => ({ exit, warnings }))
    );
  };

  test("the first coordinated release with pins pins the rollback target before its push, and each later apply", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { provide, events, registry } = yield* servingB;
        // The registry from before pins existed.
        registry.pins.clear();

        yield* provide(applyReleaseFoundation(sandboxConfig));
        expect(events).toEqual([
          "list pins",
          `pin ${digestB}`,
          `pin ${digestA}`,
          "apply plan:foundation",
          "apply deploy:foundation",
          "list pins",
        ]);

        events.length = 0;
        const baseline = yield* provide(releaseBaseline);
        const staged = yield* provide(
          stageRelease(
            sandboxConfig,
            {
              sha: shaC,
              imageDigest: digestC,
              expectedGeneration: baseline.generation,
            },
            policy
          )
        );
        expect(events).toEqual([
          "list pins",
          "apply plan:candidate",
          "apply deploy:candidate",
        ]);

        events.length = 0;
        yield* provide(
          promoteRelease(
            sandboxConfig,
            {
              releaseId: staged.releaseId,
              expectedGeneration: staged.generation,
            },
            policy
          )
        );
        // The target is pinned before the promotion is recorded, and the
        // apply checks its pins again.
        expect(events).toEqual([
          "list pins",
          `pin ${digestC}`,
          "list pins",
          "apply plan",
          "apply deploy",
          "list pins",
        ]);
        // A is stale only once C is confirmed with B as its rollback target.
        expect(registry.pinned()).toEqual([digestB, digestA, digestC]);
        yield* provide(confirmRelease(sandboxConfig, staged.releaseId, policy));
        yield* provide(applyReleaseFoundation(sandboxConfig));
        expect(registry.pinned()).toEqual([digestB, digestC]);
      })
    );
  });

  test("a promotion whose image is gone fails before it is recorded and frees the lock", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { provide, events, registry, store } = yield* servingB;
        const baseline = yield* provide(releaseBaseline);
        const staged = yield* provide(
          stageRelease(
            sandboxConfig,
            {
              sha: shaC,
              imageDigest: digestC,
              expectedGeneration: baseline.generation,
            },
            policy
          )
        );
        registry.missing.add(digestC);
        events.length = 0;
        const exit = yield* provide(
          promoteRelease(
            sandboxConfig,
            {
              releaseId: staged.releaseId,
              expectedGeneration: staged.generation,
            },
            policy
          )
        ).pipe(Effect.exit);
        expect(errorOf(exit)).toMatchObject({
          _tag: "ReleaseImageMissing",
          imageDigest: digestC,
        });
        expect(events).toEqual(["list pins", `pin ${digestC}`]);
        const { record } = yield* store.read;
        expect(record.writer).toBeNull();
        expect(record.generation).toBe(staged.generation);
        expect(record.pendingApply).toBeNull();
      })
    );
  });

  test("a rollback target already gone is a warning, and the release goes on", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { provide, registry } = yield* servingB;
        registry.pins.clear();
        registry.missing.add(digestA);
        const { exit, warnings } = yield* withWarnings(
          provide(applyReleaseFoundation(sandboxConfig))
        );
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(registry.pinned()).toEqual([digestB]);
        expect(warnings).toEqual([
          expect.stringContaining("previous release r1-aaaaaaa"),
        ]);
      })
    );
  });

  test("a registry that cannot be read fails before the apply and frees the lock", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { provide, events, registry, store } = yield* servingB;
        registry.faults.list = true;
        const exit = yield* provide(applyReleaseFoundation(sandboxConfig)).pipe(
          Effect.exit
        );
        expect(errorOf(exit)).toMatchObject({
          _tag: "ReleaseImagePinsUnavailable",
          operation: "list",
        });
        expect(events).toEqual(["list pins"]);
        expect((yield* store.read).record.writer).toBeNull();
      })
    );
  });

  test("a restore moves traffic back while the registry cannot answer", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { provide, events, registry, store } = yield* servingB;
        registry.faults.list = true;
        const { record } = yield* store.read;
        const { exit, warnings } = yield* withWarnings(
          provide(
            restoreRelease(
              sandboxConfig,
              {
                releaseId: ReleaseId.make("r1-aaaaaaa"),
                expectedGeneration: record.generation,
              },
              policy
            )
          )
        );
        expect(Exit.isSuccess(exit)).toBe(true);
        expect((yield* store.read).record.active?.imageDigest).toBe(digestA);
        // The restore decision, its apply and the cleanup each met the
        // outage and went on.
        expect(events).toEqual([
          "list pins",
          "list pins",
          "apply plan",
          "apply deploy",
          "list pins",
        ]);
        expect(warnings).toHaveLength(3);
      })
    );
  });

  test("a stack deploy unpins stale images after its apply; a plan touches no pin", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { provide, events, registry } = yield* servingB;
        registry.pins.set(digestC, true);

        yield* provide(runStack(sandboxConfig, "plan"));
        expect(events).toEqual(["apply plan"]);

        events.length = 0;
        yield* provide(runStack(sandboxConfig, "deploy"));
        expect(events).toEqual([
          "list pins",
          "apply plan",
          "apply deploy",
          "list pins",
          `unpin ${digestC}`,
        ]);
      })
    );
  });

  test("a stale pin the registry keeps never fails the settled release", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { provide, registry, store } = yield* servingB;
        registry.faults.unpin.add(digestA);
        const { exit, warnings } = yield* withWarnings(
          provide(
            deliverRelease(
              sandboxConfig,
              { sha: shaC, imageDigest: digestC },
              policy
            ).pipe(Effect.andThen(applyReleaseFoundation(sandboxConfig)))
          )
        );
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(warnings).toHaveLength(1);
        expect(registry.pinned()).toEqual([digestA, digestB, digestC]);
        const { record } = yield* store.read;
        expect(record.active?.imageDigest).toBe(digestC);
        expect(record.writer).toBeNull();
      })
    );
  });

  test("restoring a first release to absence drops its pins after the services are gone", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { provide, events, registry } = yield* setup();
        const baseline = yield* provide(releaseBaseline);
        const staged = yield* provide(
          stageRelease(
            sandboxConfig,
            {
              sha: shaA,
              imageDigest: digestA,
              expectedGeneration: baseline.generation,
            },
            policy
          )
        );
        yield* provide(
          promoteRelease(
            sandboxConfig,
            {
              releaseId: staged.releaseId,
              expectedGeneration: staged.generation,
            },
            policy
          )
        );
        expect(registry.pinned()).toEqual([digestA]);

        events.length = 0;
        yield* provide(
          restoreCoordinatedRelease(sandboxConfig, { baseline, staged }, policy)
        );
        expect(events).toEqual([
          "apply plan:absence",
          "apply deploy:absence",
          "list pins",
          `unpin ${digestA}`,
        ]);
        expect(registry.pinned()).toEqual([]);
      })
    );
  });
});
