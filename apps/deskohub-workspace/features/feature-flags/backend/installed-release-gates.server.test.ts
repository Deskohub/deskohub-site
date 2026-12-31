import { beforeEach, expect, mock, test } from "bun:test";
import { postHogFeatureFlags } from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import { Effect } from "effect";
import { own } from "@/shared/rpc/preview-frontend-session.test-utils";
import {
  inventoryPreviews,
  runInInstalledPreview,
  runInStalePreviewContinuation,
} from "@/shared/rpc/preview-public-inventory.test-utils";
import { recordNextCache } from "@/shared/testing/next-cache-recorder.test-utils";

const nextCache = recordNextCache();
mock.module("next/cache", () => nextCache.module);

const config = { ...(await import("@/shared/backend/config/posthog.config")) };
const releases = Object.fromEntries(
  postHogFeatureFlags.keys.map((key) => [key, key === "office_page"])
);
let settingsReads = 0;
mock.module("@/shared/backend/config/posthog.config", () => ({
  ...config,
  postHogRuntimeConfig: {
    ...config.postHogRuntimeConfig,
    get featureFlagOverrides() {
      settingsReads++;
      return releases;
    },
  },
}));

const { getActivePublicSales } = await import(
  "@/features/discounts/active-public-sales.server"
);
const { loadSharedPriceList, loadVisitorPriceList } = await import(
  "@/features/pricing/backend/price-list.server"
);
const { loadGlobalRelease } = await import("./global-release.server");
const open = inventoryPreviews();
const sales = () =>
  Effect.runPromise(getActivePublicSales({ locale: "en-US" }));

beforeEach(() => {
  nextCache.clear();
  settingsReads = 0;
});

test("shared and visitor prices use the installed office release without reading shared website caches", async () => {
  const preview = await open({ target: own });
  await runInInstalledPreview(preview, "/", async () => {
    const shared = await loadSharedPriceList("en-US");
    expect(shared.variesByVisitor).toBe(false);
    for (const list of [shared, await loadVisitorPriceList("en-US")]) {
      expect(list.catalog.offerings.map(({ kind }) => kind)).toContain(
        "office"
      );
    }
    expect(nextCache.calls).toEqual([]);
  });
});

test("the installed release choices open the office and hide Calendar sales without a shared snapshot", async () => {
  const preview = await open({ target: own });
  await runInInstalledPreview(preview, "/", async () => {
    expect(await loadGlobalRelease("office_page")).toBe("on");
    expect(await sales()).toEqual([]);
    expect(nextCache.calls).toEqual([]);
  });
});

test("a finished request no longer reads release settings for sales or prices", async () => {
  const preview = await open({ target: own });
  await runInStalePreviewContinuation(preview, "/", async () => {
    settingsReads = 0;
    expect(await sales()).toEqual([]);
    for (const list of [
      await loadSharedPriceList("en-US"),
      await loadVisitorPriceList("en-US"),
    ]) {
      expect(list.catalog.offerings.map(({ kind }) => kind)).not.toContain(
        "office"
      );
    }
    expect(await loadGlobalRelease("office_page")).toBe("off");
    expect(settingsReads).toBe(0);
    expect(nextCache.calls).toEqual([]);
  });
});
