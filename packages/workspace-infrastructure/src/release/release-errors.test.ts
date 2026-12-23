import { expect, test } from "bun:test";
import * as Predicate from "effect/Predicate";
import * as stackTarget from "../stack-target";
import * as liveReleaseServices from "./live-release-services";
import * as releaseDelivery from "./release-delivery";
import * as releasePlatform from "./release-platform";
import * as releaseReconciler from "./release-reconciler";
import * as releaseRecordStore from "./release-record-store";
import * as releaseWriter from "./release-writer";

const errorClasses = [
  stackTarget,
  liveReleaseServices,
  releaseDelivery,
  releasePlatform,
  releaseReconciler,
  releaseRecordStore,
  releaseWriter,
]
  .flatMap((module) => Object.values(module))
  .filter(Predicate.isFunction)
  .filter(({ prototype }) => prototype instanceof Error);

test("every release error says what happened, not only its name", () => {
  expect(errorClasses).toContain(releaseWriter.ReleaseWriterBusy);
  const silent = errorClasses.filter(
    ({ prototype }) => !Object.hasOwn(prototype, "message")
  );
  expect(silent.map(({ name }) => name)).toEqual([]);
});

test("a refused release names the lock that refuses it", () => {
  const { message } = new releaseWriter.ReleaseWriterBusy({
    fingerprint: "0123456789ab",
    operation: "promote",
    acquiredAt: "2026-12-07T10:00:00Z",
    state: "in-doubt",
  });
  expect(message).toContain("0123456789ab");
  expect(message).toContain("promote");
  expect(message).toContain("2026-12-07T10:00:00Z");
});

test("a failed stack run gives its reason", () => {
  for (const outcome of ["not-started", "unknown"] as const) {
    const { message } = new releasePlatform.ReleaseServiceApplyFailed({
      generation: 5,
      outcome,
      reason: "exit reason",
    });
    expect(message).toContain("exit reason");
  }
});
