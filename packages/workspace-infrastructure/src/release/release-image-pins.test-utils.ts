import * as Effect from "effect/Effect";
import type { ImageDigest } from "../config/stack-config";
import {
  ReleaseImageMissing,
  type ReleaseImagePin,
  ReleaseImagePins,
  ReleaseImagePinsUnavailable,
} from "./release-platform";

export interface FakeImageRegistryOptions {
  /** Digests the registry no longer holds; pinning one fails. */
  readonly missing?: Iterable<ImageDigest>;
  /** Pins present before the run; `holds: false` is a moved tag. */
  readonly pins?: Iterable<ReleaseImagePin>;
  /** Where registry calls are logged, shared to assert ordering. */
  readonly log?: Array<string>;
}

/** Operations the next calls fail as unavailable, per operation. */
interface ImageRegistryFaults {
  list: boolean;
  /** Every call hangs without an answer. */
  stall: boolean;
  readonly pin: Set<ImageDigest>;
  readonly unpin: Set<ImageDigest>;
}

/**
 * An image registry that keeps rollback pins in memory and answers like
 * the Artifact Registry adapter: an existing pin counts as made, and a
 * missing pin as removed, whether or not it holds.
 */
export const makeFakeImageRegistry = (
  options: FakeImageRegistryOptions = {}
) => {
  const pins = new Map<ImageDigest, boolean>(
    Array.from(options.pins ?? [], ({ imageDigest, holds }) => [
      imageDigest,
      holds,
    ])
  );
  const missing = new Set(options.missing);
  const log = options.log ?? [];
  const faults: ImageRegistryFaults = {
    list: false,
    stall: false,
    pin: new Set(),
    unpin: new Set(),
  };
  const unavailable = (operation: ReleaseImagePinsUnavailable["operation"]) =>
    new ReleaseImagePinsUnavailable({
      operation,
      status: 503,
      reason: "Artifact Registry answered HTTP 503",
    });
  const registry = ReleaseImagePins.of({
    list: Effect.suspend(() => {
      log.push("list pins");
      if (faults.stall) {
        return Effect.never;
      }
      return faults.list
        ? Effect.fail(unavailable("list"))
        : Effect.succeed(
            Array.from(pins, ([imageDigest, holds]) => ({ imageDigest, holds }))
          );
    }),
    pin: (imageDigest) =>
      Effect.suspend((): ReturnType<ReleaseImagePins["Service"]["pin"]> => {
        log.push(`pin ${imageDigest}`);
        if (faults.pin.has(imageDigest)) {
          return Effect.fail(unavailable("pin"));
        }
        if (missing.has(imageDigest)) {
          return Effect.fail(new ReleaseImageMissing({ imageDigest }));
        }
        if (!pins.has(imageDigest)) {
          pins.set(imageDigest, true);
        }
        return Effect.void;
      }),
    unpin: (imageDigest) =>
      Effect.suspend(() => {
        log.push(`unpin ${imageDigest}`);
        if (faults.unpin.has(imageDigest)) {
          return Effect.fail(unavailable("unpin"));
        }
        pins.delete(imageDigest);
        return Effect.void;
      }),
  });
  /** The digests pinned now, holding or not, in insertion order. */
  const pinned = () => Array.from(pins.keys());
  return { registry, faults, log, pinned, pins, missing };
};
