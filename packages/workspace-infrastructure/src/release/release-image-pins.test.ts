import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { ImageDigest } from "../config/stack-config";
import {
  pinReleaseImages,
  unpinStaleReleaseImages,
} from "./release-image-pins";
import { makeFakeImageRegistry } from "./release-image-pins.test-utils";
import { ReleaseImagePins } from "./release-platform";
import {
  emptyReleaseRecord,
  GitSha,
  ReleaseId,
  type ReleaseOperation,
  type ReleaseRecord,
  type VerifiedDeployment,
} from "./release-record";
import {
  makeInMemoryReleaseRecordStore,
  ReleaseRecordStore,
} from "./release-record-store";
import { HeldReleaseWriter, writerDigestOf } from "./release-writer";
import { heldBy, testWriterToken } from "./release-writer.test-utils";

const digestA = ImageDigest.make(`sha256:${"1".repeat(64)}`);
const digestB = ImageDigest.make(`sha256:${"2".repeat(64)}`);
const digestC = ImageDigest.make(`sha256:${"3".repeat(64)}`);

const deployment = (
  generation: number,
  imageDigest: ImageDigest
): VerifiedDeployment => ({
  releaseId: ReleaseId.make(`r${generation}-aaaaaaa`),
  sha: GitSha.make("a".repeat(40)),
  imageDigest,
  origin: "cloud-run",
  revision: `workspace-api-r${generation}-aaaaaaa`,
  verifiedAt: "2026-11-22T10:00:00.000Z",
});

/** Release 1 ran A, release 4 runs B, and release 7 is being promoted on C. */
const promoting: ReleaseRecord = {
  ...emptyReleaseRecord,
  generation: 8,
  trafficGeneration: 2,
  active: deployment(4, digestB),
  previous: deployment(1, digestA),
  pendingApply: {
    operation: "promote",
    target: deployment(7, digestC),
    trafficGeneration: 3,
    startedAt: "2026-11-22T10:00:00.000Z",
  },
};

const serving: ReleaseRecord = { ...promoting, pendingApply: null };

/**
 * Runs `effect` as the writer of `record`, stored under its lock, over the
 * fake `registry`, with a test clock that skips every deadline.
 */
const runAsWriter = <A, E>(
  record: ReleaseRecord,
  effect: Effect.Effect<
    A,
    E,
    HeldReleaseWriter | ReleaseImagePins | ReleaseRecordStore
  >,
  registry = makeFakeImageRegistry(),
  operation: ReleaseOperation = "deliver"
) => {
  const warnings: Array<string> = [];
  const logger = Logger.make(({ logLevel, message }) => {
    if (logLevel === "Warn") {
      warnings.push([message].flat().join(" "));
    }
  });
  return Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* makeInMemoryReleaseRecordStore(
        record.writer === null ? heldBy(record, operation) : record
      );
      const applyInFlight = yield* Ref.make(false);
      const fiber = yield* Effect.forkChild(
        effect.pipe(
          Effect.provideService(HeldReleaseWriter, {
            writer: {
              token: testWriterToken,
              holderDigest: writerDigestOf(testWriterToken),
              operation,
            },
            applyInFlight,
            tookOver: false,
            settling: null,
          }),
          Effect.provideService(ReleaseRecordStore, store),
          Effect.provideService(ReleaseImagePins, registry.registry),
          Effect.exit
        )
      );
      yield* TestClock.adjust("10 minutes");
      return { exit: yield* Fiber.join(fiber) };
    }).pipe(
      Effect.provide(Layer.mergeAll(Logger.layer([logger]), TestClock.layer()))
    )
  ).then((result) => ({ ...result, registry, warnings }));
};

const failureOf = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) {
    throw new Error("expected a failure");
  }
  const reason = exit.cause.reasons[0];
  return reason?._tag === "Fail" ? reason.error : reason;
};

describe("pinning release images before an apply", () => {
  test("pins the pending target, the active and the previous image", async () => {
    const run = await runAsWriter(promoting, pinReleaseImages(promoting));
    expect(Exit.isSuccess(run.exit)).toBe(true);
    expect(run.registry.log).toEqual([
      "list pins",
      `pin ${digestC}`,
      `pin ${digestB}`,
      `pin ${digestA}`,
    ]);
  });

  test("pins an image once when the target is also the rollback target", async () => {
    const restoring: ReleaseRecord = {
      ...serving,
      pendingApply: {
        operation: "restore",
        target: deployment(1, digestA),
        trafficGeneration: 3,
        startedAt: "2026-11-22T10:00:00.000Z",
      },
    };
    const run = await runAsWriter(restoring, pinReleaseImages(restoring));
    expect(Exit.isSuccess(run.exit)).toBe(true);
    expect(run.registry.log).toEqual([
      "list pins",
      `pin ${digestA}`,
      `pin ${digestB}`,
    ]);
  });

  test("keeps pins that hold and asks nothing while the record runs no image", async () => {
    const pinned = await runAsWriter(
      serving,
      pinReleaseImages(serving),
      makeFakeImageRegistry({
        pins: [
          { imageDigest: digestA, holds: true },
          { imageDigest: digestB, holds: true },
        ],
      })
    );
    expect(Exit.isSuccess(pinned.exit)).toBe(true);
    expect(pinned.registry.log).toEqual(["list pins"]);

    const empty = await runAsWriter(
      emptyReleaseRecord,
      pinReleaseImages(emptyReleaseRecord)
    );
    expect(Exit.isSuccess(empty.exit)).toBe(true);
    expect(empty.registry.log).toEqual([]);
  });

  test("replaces a pin tag that was moved to another image", async () => {
    const run = await runAsWriter(
      serving,
      pinReleaseImages(serving),
      makeFakeImageRegistry({
        pins: [
          { imageDigest: digestA, holds: true },
          { imageDigest: digestB, holds: false },
        ],
      })
    );
    expect(Exit.isSuccess(run.exit)).toBe(true);
    expect(run.registry.log).toEqual([
      "list pins",
      `unpin ${digestB}`,
      `pin ${digestB}`,
    ]);
    expect(run.registry.pins.get(digestB)).toBe(true);
  });

  test("fails before anything else is pinned when the target's image is gone", async () => {
    const run = await runAsWriter(
      promoting,
      pinReleaseImages(promoting),
      makeFakeImageRegistry({
        missing: [digestC],
      })
    );
    expect(failureOf(run.exit)).toMatchObject({
      _tag: "ReleaseImageMissing",
      imageDigest: digestC,
    });
    expect(run.registry.log).toEqual(["list pins", `pin ${digestC}`]);
  });

  test("warns and pins the rest when the active or previous image is gone", async () => {
    const run = await runAsWriter(
      promoting,
      pinReleaseImages(promoting),
      makeFakeImageRegistry({
        missing: [digestB, digestA],
      })
    );
    expect(Exit.isSuccess(run.exit)).toBe(true);
    expect(run.registry.pinned()).toEqual([digestC]);
    expect(run.warnings).toHaveLength(2);
    expect(run.warnings[0]).toContain("r4-aaaaaaa");
    expect(run.warnings[0]).toContain(digestB);
    expect(run.warnings[1]).toContain("r1-aaaaaaa");
  });

  test("a release fails when the registry cannot list or pin, whatever the image's role", async () => {
    const unlistable = makeFakeImageRegistry();
    unlistable.faults.list = true;
    const unlisted = await runAsWriter(
      serving,
      pinReleaseImages(serving),
      unlistable
    );
    expect(failureOf(unlisted.exit)).toMatchObject({
      _tag: "ReleaseImagePinsUnavailable",
      operation: "list",
    });

    const unpinnable = makeFakeImageRegistry();
    unpinnable.faults.pin.add(digestA);
    const unpinned = await runAsWriter(
      serving,
      pinReleaseImages(serving),
      unpinnable
    );
    expect(failureOf(unpinned.exit)).toMatchObject({
      _tag: "ReleaseImagePinsUnavailable",
      operation: "pin",
    });
    expect(unpinned.registry.log).toEqual([
      "list pins",
      `pin ${digestB}`,
      `pin ${digestA}`,
    ]);
  });

  test("a release fails when the registry does not answer in time", async () => {
    const registry = makeFakeImageRegistry();
    registry.faults.stall = true;
    const run = await runAsWriter(serving, pinReleaseImages(serving), registry);
    expect(failureOf(run.exit)).toMatchObject({
      _tag: "ReleaseImagePinsUnavailable",
      reason: "the registry did not answer in time",
    });
  });

  test("a restore or recover goes on when the registry cannot answer, but not without its target", async () => {
    const hanging = makeFakeImageRegistry();
    hanging.faults.stall = true;
    const hung = await runAsWriter(
      promoting,
      pinReleaseImages(promoting),
      hanging,
      "restore"
    );
    expect(Exit.isSuccess(hung.exit)).toBe(true);
    expect(hung.warnings).toEqual([
      expect.stringContaining("did not answer in time"),
    ]);
    for (const operation of ["restore", "recover"] as const) {
      const registry = makeFakeImageRegistry();
      registry.faults.list = true;
      const run = await runAsWriter(
        promoting,
        pinReleaseImages(promoting),
        registry,
        operation
      );
      expect(Exit.isSuccess(run.exit)).toBe(true);
      expect(run.warnings).toEqual([
        expect.stringContaining("Artifact Registry answered HTTP 503"),
      ]);
    }
    const gone = await runAsWriter(
      promoting,
      pinReleaseImages(promoting),
      makeFakeImageRegistry({ missing: [digestC] }),
      "restore"
    );
    expect(failureOf(gone.exit)).toMatchObject({
      _tag: "ReleaseImageMissing",
      imageDigest: digestC,
    });
  });
});

describe("unpinning stale release images once settled", () => {
  test("leaves every pin alone once the record no longer names its lock", async () => {
    const otherWriter = heldBy(emptyReleaseRecord, "deliver").writer;
    if (otherWriter === null) {
      throw new Error("expected a held lock");
    }
    const registry = makeFakeImageRegistry({
      pins: [{ imageDigest: digestA, holds: true }],
    });
    const run = await runAsWriter(
      {
        ...emptyReleaseRecord,
        writer: {
          ...otherWriter,
          holderDigest: writerDigestOf(Redacted.make("another-writer")),
        },
      },
      unpinStaleReleaseImages(),
      registry
    );
    expect(Exit.isSuccess(run.exit)).toBe(true);
    expect(registry.log).toEqual([]);
    expect(run.warnings).toEqual([
      expect.stringContaining("ReleaseWriterLost"),
    ]);
  });

  test("logs a registry that does not answer in time instead of failing", async () => {
    const registry = makeFakeImageRegistry({
      pins: [{ imageDigest: digestC, holds: true }],
    });
    registry.faults.stall = true;
    const run = await runAsWriter(serving, unpinStaleReleaseImages(), registry);
    expect(Exit.isSuccess(run.exit)).toBe(true);
    expect(run.warnings).toEqual([
      expect.stringContaining("did not answer in time"),
    ]);
  });

  test("deletes only the pins of images the record no longer runs", async () => {
    const run = await runAsWriter(
      serving,
      unpinStaleReleaseImages(),
      makeFakeImageRegistry({
        pins: [
          { imageDigest: digestA, holds: true },
          { imageDigest: digestB, holds: true },
          { imageDigest: digestC, holds: true },
        ],
      })
    );
    expect(Exit.isSuccess(run.exit)).toBe(true);
    expect(run.registry.log).toEqual(["list pins", `unpin ${digestC}`]);
    expect(run.registry.pinned()).toEqual([digestA, digestB]);
  });

  test("keeps the pending target's pin", async () => {
    const run = await runAsWriter(
      promoting,
      unpinStaleReleaseImages(),
      makeFakeImageRegistry({
        pins: [{ imageDigest: digestC, holds: true }],
      })
    );
    expect(Exit.isSuccess(run.exit)).toBe(true);
    expect(run.registry.log).toEqual(["list pins"]);
  });

  test("drops every pin once the record runs nothing", async () => {
    const run = await runAsWriter(
      emptyReleaseRecord,
      unpinStaleReleaseImages(),
      makeFakeImageRegistry({
        pins: [
          { imageDigest: digestA, holds: true },
          { imageDigest: digestB, holds: false },
        ],
      })
    );
    expect(Exit.isSuccess(run.exit)).toBe(true);
    expect(run.registry.pinned()).toEqual([]);
  });

  test("logs a pin it cannot delete and still deletes the others", async () => {
    const registry = makeFakeImageRegistry({
      pins: [
        { imageDigest: digestA, holds: true },
        { imageDigest: digestC, holds: true },
      ],
    });
    registry.faults.unpin.add(digestA);
    const run = await runAsWriter(
      emptyReleaseRecord,
      unpinStaleReleaseImages(),
      registry
    );
    expect(Exit.isSuccess(run.exit)).toBe(true);
    expect(registry.pinned()).toEqual([digestA]);
    expect(run.warnings).toEqual([
      expect.stringContaining("ReleaseImagePinsUnavailable"),
    ]);
  });

  test("logs a registry it cannot list instead of failing", async () => {
    const registry = makeFakeImageRegistry({
      pins: [{ imageDigest: digestC, holds: true }],
    });
    registry.faults.list = true;
    const run = await runAsWriter(serving, unpinStaleReleaseImages(), registry);
    expect(Exit.isSuccess(run.exit)).toBe(true);
    expect(registry.pinned()).toEqual([digestC]);
    expect(run.warnings).toHaveLength(1);
  });
});
