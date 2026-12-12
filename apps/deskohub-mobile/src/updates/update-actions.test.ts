import { expect, test } from "bun:test";
import { Effect } from "effect";
import type { OtaUpdateSource } from "./ota-update";
import { canInstall, requiredBundle } from "./update-actions";

const noBundle: OtaUpdateSource = {
  checkForUpdateAsync: async () =>
    ({
      isAvailable: false,
      isRollBackToEmbedded: false,
      reason: "noUpdateAvailableOnServer",
    }) as Awaited<ReturnType<OtaUpdateSource["checkForUpdateAsync"]>>,
  fetchUpdateAsync: () => Promise.reject(new Error("Unexpected download")),
};
test("only a downloaded JS update is reusable for a required restart", async () => {
  const ready = { kind: "update", updateId: "ready" } as const;
  expect(await Effect.runPromise(requiredBundle(noBundle, ready))).toBe(ready);
  expect(
    await Effect.runPromise(requiredBundle(noBundle, { kind: "embedded" }))
  ).toBeUndefined();
});
test("a changed requirement disqualifies an earlier pending installation", () => {
  const offer = { versionName: "1.2.0", versionCode: 12 };
  const requirement = {
    _tag: "UpgradeRequired",
    minSupportedJsApiVersion: 0,
    minSupportedVersionCode: 12,
    reason: "native",
  } as const;
  expect(canInstall(offer, requirement)).toBeTrue();
  expect(
    canInstall(offer, { ...requirement, minSupportedVersionCode: 13 })
  ).toBeFalse();
  expect(canInstall(offer, { ...requirement, reason: "js" })).toBeFalse();
});
