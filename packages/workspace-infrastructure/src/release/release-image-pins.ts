import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type { ImageDigest } from "../config/stack-config";
import {
  ReleaseImagePins,
  ReleaseImagePinsUnavailable,
} from "./release-platform";
import type {
  ReleaseId,
  ReleaseOperation,
  ReleaseRecord,
} from "./release-record";
import { HeldReleaseWriter, readHeldReleaseRecord } from "./release-writer";

/**
 * How long pinning may hold a step under the writer lock. Each registry
 * request retries within its own bound; these cap a step's total, so a
 * registry that hangs fails a release, and only delays a recovery or the
 * cleanup, by at most this much.
 */
const pinDeadlines = {
  release: Duration.minutes(1),
  recovery: Duration.seconds(30),
  cleanup: Duration.seconds(30),
};

/**
 * Why the record may still run an image: the pending apply's target runs
 * next, the active release serves, and the previous release is the
 * rollback target.
 */
type PinnedImageRole = "target" | "active" | "previous";

interface PinnedImage {
  readonly role: PinnedImageRole;
  readonly releaseId: ReleaseId;
}

const recoveryOperations: ReadonlySet<ReleaseOperation> = new Set([
  "restore",
  "recover",
]);

/**
 * Pin every image `record` may still run, under the writer lock, so
 * retention never deletes a rollback target however long a release serves.
 * A step that writes a traffic change pins the record it decided before
 * writing it, and every apply pins the stored record before it starts.
 *
 * A missing target fails before the record or the platform changes: no
 * apply could run it. A missing active or previous image is a loud
 * warning, not a failure: nothing can bring it back, and failing would
 * block every later release, the one that replaces it included.
 *
 * A registry that cannot answer in time fails a release as well, so a
 * lapse in protection stops the next release instead of passing unseen. A
 * restore or recover logs it and goes on: recovery never waits on the
 * registry.
 */
export const pinReleaseImages = Effect.fn("WorkspaceRelease.pinReleaseImages")(
  function* (record: ReleaseRecord) {
    const { writer } = yield* HeldReleaseWriter;
    const images = recordImages(record);
    if (images.size === 0) {
      return;
    }
    const recovering = recoveryOperations.has(writer.operation);
    const pinned = pinImages(images).pipe(
      Effect.timeoutOrElse({
        duration: recovering ? pinDeadlines.recovery : pinDeadlines.release,
        orElse: () => Effect.fail(outlasted("pin")),
      })
    );
    yield* recovering
      ? pinned.pipe(
          Effect.catchTag("ReleaseImagePinsUnavailable", (error) =>
            Effect.logWarning(
              `Recovery goes on without pinning its release images: ${error.reason}.`
            )
          )
        )
      : pinned;
  }
);

/**
 * Delete the pins of images the record can no longer run, once it has
 * settled. Best effort: a pin left behind only keeps an image longer, so
 * a failure is logged and never fails the step that settled.
 */
export const unpinStaleReleaseImages = Effect.fn(
  "WorkspaceRelease.unpinStaleReleaseImages"
)(
  function* () {
    const images = recordImages(yield* readHeldReleaseRecord);
    const registry = yield* ReleaseImagePins;
    const pins = yield* registry.list;
    yield* Effect.forEach(
      pins.filter(({ imageDigest }) => !images.has(imageDigest)),
      ({ imageDigest }) =>
        registry.unpin(imageDigest).pipe(Effect.catch(warnStalePinsRemain)),
      { discard: true }
    );
  },
  Effect.timeoutOrElse({
    duration: pinDeadlines.cleanup,
    orElse: () => Effect.fail(outlasted("unpin")),
  }),
  Effect.catch(warnStalePinsRemain)
);

/**
 * The images the record may still run, each under its most binding role:
 * a digest that is both the target and the previous release is a target.
 */
const recordImages = (
  record: ReleaseRecord
): ReadonlyMap<ImageDigest, PinnedImage> => {
  const images = new Map<ImageDigest, PinnedImage>();
  const deployments = [
    ["target", record.pendingApply?.target ?? null],
    ["active", record.active],
    ["previous", record.previous],
  ] as const;
  for (const [role, deployment] of deployments) {
    if (deployment !== null && !images.has(deployment.imageDigest)) {
      images.set(deployment.imageDigest, {
        role,
        releaseId: deployment.releaseId,
      });
    }
  }
  return images;
};

const pinImages = Effect.fnUntraced(function* (
  images: ReadonlyMap<ImageDigest, PinnedImage>
) {
  const registry = yield* ReleaseImagePins;
  const pins = yield* registry.list;
  yield* Effect.forEach(
    images,
    ([imageDigest, { role, releaseId }]) => {
      const pin = pins.find((existing) => existing.imageDigest === imageDigest);
      if (pin?.holds === true) {
        return Effect.void;
      }
      // A moved tag protects some other image: replace it with a true pin.
      const pinned = (
        pin === undefined ? Effect.void : registry.unpin(imageDigest)
      ).pipe(Effect.andThen(registry.pin(imageDigest)));
      return role === "target"
        ? pinned
        : pinned.pipe(
            Effect.catchTag("ReleaseImageMissing", () =>
              Effect.logWarning(
                `The ${role} release ${releaseId} can no longer be restored: its image ${imageDigest} is gone from the registry.`
              )
            )
          );
    },
    { discard: true }
  );
});

const outlasted = (operation: ReleaseImagePinsUnavailable["operation"]) =>
  new ReleaseImagePinsUnavailable({
    operation,
    status: null,
    reason: "the registry did not answer in time",
  });

function warnStalePinsRemain(error: {
  readonly _tag: string;
  readonly reason?: string;
}) {
  return Effect.logWarning(
    `Stale release image pins remain in the registry (${error._tag}${error.reason === undefined ? "" : `: ${error.reason}`}).`
  );
}
