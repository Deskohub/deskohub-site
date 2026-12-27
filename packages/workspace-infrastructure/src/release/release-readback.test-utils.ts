import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { ImageDigest } from "../config/stack-config";
import type { ReleaseWorker, TrafficReadback } from "./release-reconciler";
import { confirmPromotion, settleApply } from "./release-reconciler";
import type { ReleaseRecord } from "./release-record";

/** Every worker ready and serving one image, as settlement reads them. */
export const workersServing = (
  imageDigest: ImageDigest | null
): Readonly<Record<ReleaseWorker, TrafficReadback>> => ({
  "tasks-worker": {
    servingRevision: "workspace-tasks-worker-00001",
    servingImageDigest: imageDigest,
    trafficGeneration: null,
  },
  "scheduler-worker": {
    servingRevision: "workspace-scheduler-worker-00001",
    servingImageDigest: imageDigest,
    trafficGeneration: null,
  },
  webhooks: {
    servingRevision: "workspace-webhooks-00001",
    servingImageDigest: imageDigest,
    trafficGeneration: null,
  },
});

/** Readback in which the record's pending traffic change has landed. */
export const landedTraffic = ({ pendingApply }: ReleaseRecord) => ({
  readback: {
    servingRevision: pendingApply?.target.revision ?? null,
    servingImageDigest: pendingApply?.target.imageDigest ?? null,
    trafficGeneration: pendingApply?.trafficGeneration ?? null,
  },
  workers: workersServing(pendingApply?.target.imageDigest ?? null),
});

/** The record once its pending promotion has landed and passed its checks. */
export const confirmedPromotion = (pending: ReleaseRecord, now: DateTime.Utc) =>
  settleApply(pending, {
    expectedGeneration: pending.generation,
    ...landedTraffic(pending),
    now,
  }).pipe(
    Effect.flatMap((unverified) =>
      unverified.pendingApply === null
        ? Effect.die("only a promotion is confirmed")
        : confirmPromotion(unverified, {
            releaseId: unverified.pendingApply.target.releaseId,
            ...landedTraffic(unverified),
            now,
          })
    )
  );
