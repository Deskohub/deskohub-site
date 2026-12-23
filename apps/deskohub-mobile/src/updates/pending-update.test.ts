import { expect, test } from "bun:test";
import type { ReadyUpdate } from "./ota-update";
import { createPendingUpdate } from "./pending-update";

const update = (updateId: string): ReadyUpdate => ({
  kind: "update",
  updateId,
});

test("an update handled at start-up is kept without a restart due", () => {
  const pending = createPendingUpdate();
  pending.keep(update("a"));
  expect(pending.get()).toEqual({ ready: update("a"), restartDue: false });
});

test("an update found on a return to the app makes a restart due", () => {
  const pending = createPendingUpdate();
  pending.checkedOnReturn(update("a"));
  expect(pending.get()).toEqual({ ready: update("a"), restartDue: true });
});

test("a return to the app makes a kept download due even when its check finds nothing", () => {
  const pending = createPendingUpdate();
  pending.keep(update("a"));
  pending.checkedOnReturn(undefined);
  expect(pending.get()).toEqual({ ready: update("a"), restartDue: true });
});

test("a check that found nothing doesn't make a later start-up download due", () => {
  const pending = createPendingUpdate();
  pending.checkedOnReturn(undefined);
  expect(pending.get()).toBeUndefined();
  pending.keep(update("a"));
  expect(pending.get()?.restartDue).toBeFalse();
});

test("a download shared by start-up and a return to the app is due in either order", () => {
  const pending = createPendingUpdate();
  pending.checkedOnReturn(update("a"));
  pending.keep(update("a"));
  expect(pending.get()?.restartDue).toBeTrue();
  pending.startLaunch();
  pending.keep(update("a"));
  pending.checkedOnReturn(update("a"));
  expect(pending.get()?.restartDue).toBeTrue();
});

test("the newest find replaces the last, a rollback included", () => {
  const pending = createPendingUpdate();
  pending.checkedOnReturn(update("a"));
  pending.checkedOnReturn({ kind: "embedded" });
  expect(pending.get()).toEqual({
    ready: { kind: "embedded" },
    restartDue: true,
  });
});

test("opening the app again in the same runtime starts without a restart due", () => {
  const pending = createPendingUpdate();
  pending.checkedOnReturn(update("a"));
  pending.startLaunch();
  pending.keep(update("a"));
  expect(pending.get()?.restartDue).toBeFalse();
});
