import "@/shared/testing/workspace-test-env";

import { describe, expect, mock, spyOn, test } from "bun:test";
import { makeWorkspaceFeatureFlagEvaluationMode } from "@deskohub/workspace-backend/features/feature-flags/backend/feature-flag-evaluation-mode";
import { ReleaseGateUnavailableError } from "@/features/feature-flags/backend/release-gate";
import { recordNextCache } from "@/shared/testing/next-cache-recorder.test-utils";

// The gate reads the flag's global release through a `"use cache"` loader,
// and outside a Next.js render there is no cache to set a lifetime on.
const nextCacheModule = await import("next/cache");
mock.module("next/cache", () => ({
  ...nextCacheModule,
  ...recordNextCache().module,
}));

// The after-connection reader waits for request time, which a test outside
// a render reaches at once.
const nextServer = await import("next/server");
mock.module("next/server", () => ({
  ...nextServer,
  connection: () => Promise.resolve(),
}));

// No classification could be read while `unclassified`; otherwise the
// meeting-room page is constant on.
let unclassified = true;
const classifyNextWorkspaceFeatureFlags = async () => ({
  classified: !unclassified,
  values: unclassified ? {} : { meeting_room_page: true },
});
const mode = makeWorkspaceFeatureFlagEvaluationMode(
  classifyNextWorkspaceFeatureFlags
);
mock.module(
  "@/features/feature-flags/backend/feature-flag-evaluation-mode.server",
  () => ({
    classifyNextWorkspaceFeatureFlags,
    getGlobalWorkspaceFeatureFlagValues: mode.globalValues,
    getGlobalWorkspaceFeatureFlagValue: mode.globalValue,
    getWorkspaceFeatureFlagConstancy: mode.constancy,
  })
);

const { isMeetingRoomPageEnabled, isMeetingRoomPageOpenAfterConnection } =
  await import("./meeting-room-release-gate.server");

describe("meeting-room page release gate readers", () => {
  test("reject for stored output but stay closed after connection() while PostHog can't decide the flag", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      unclassified = true;

      await expect(isMeetingRoomPageEnabled()).rejects.toBeInstanceOf(
        ReleaseGateUnavailableError
      );
      await expect(isMeetingRoomPageOpenAfterConnection()).resolves.toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  test("agree while the flag is decided", async () => {
    unclassified = false;

    await expect(isMeetingRoomPageEnabled()).resolves.toBe(true);
    await expect(isMeetingRoomPageOpenAfterConnection()).resolves.toBe(true);
  });
});
