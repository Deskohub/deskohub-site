import "@/shared/testing/workspace-test-env";
import "@/shared/polyfills/temporal";

import { expect, mock, test } from "bun:test";
import { Effect, Layer } from "effect";
import { own, sibling } from "@/shared/rpc/preview-frontend-session.test-utils";
import {
  inventoryPreviews,
  runInInstalledPreview,
  runInStalePreviewContinuation,
} from "@/shared/rpc/preview-public-inventory.test-utils";
import { recordNextCache } from "@/shared/testing/next-cache-recorder.test-utils";

const nextCache = recordNextCache();
mock.module("next/cache", () => nextCache.module);
const local = mock(() => Effect.die("unexpected website Dotypos read"));
mock.module("@/shared/backend/config/dotypos.config", () => ({
  WorkspaceDotyposLayer: Layer.unwrap(Effect.suspend(local)),
}));
const { loadFaqOccupancyStats } = await import("./faq-occupancy.server");
const open = inventoryPreviews();

test("keeps last month's occupancy on each installed site without sharing the numbers", async () => {
  const alpha = { averageReservationsPerDay: 3.2, coworkSeatCapacity: 4 };
  const beta = { averageReservationsPerDay: 0, coworkSeatCapacity: 8 };
  const a = await open({ target: own, occupancy: alpha });
  const b = await open({ target: sibling, occupancy: beta });
  const load = (preview: typeof a) =>
    runInInstalledPreview(preview, "/en-US/faq", loadFaqOccupancyStats);
  expect(await Promise.all([load(a), load(b)])).toEqual([alpha, beta]);
  expect(await load(a)).toEqual(alpha);
  expect(
    await runInStalePreviewContinuation(a, "/en-US/faq", loadFaqOccupancyStats)
  ).toBeUndefined();
  await runInInstalledPreview(a, "/en-US/faq", async () => {
    await a.close();
    expect(await loadFaqOccupancyStats()).toBeUndefined();
  });
  const down = await open({ target: sibling, unavailable: true });
  expect(await load(down)).toBeUndefined();
  expect(local).not.toHaveBeenCalled();
  expect(nextCache.calls).toEqual([]);
});
