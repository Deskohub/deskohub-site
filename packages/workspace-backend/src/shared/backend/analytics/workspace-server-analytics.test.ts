import { describe, expect, test } from "bun:test";
import { ConfigProvider, Effect, Exit } from "effect";
import { ServerAnalytics } from "./server-analytics.service";
import { WorkspaceServerAnalyticsLayer } from "./workspace-server-analytics";

describe("Workspace server analytics", () => {
  test("captures without PostHog configuration, dropping the event", async () => {
    const exit = await Effect.flatMap(ServerAnalytics, (analytics) =>
      analytics.capture({
        name: "synthetic event",
        subject: {
          kind: "record",
          recordId: "synthetic-record",
          occurrenceId: "synthetic-record",
        },
        properties: {},
        timestamp: Temporal.Instant.from("2026-06-17T12:00:00.000Z"),
      })
    ).pipe(
      Effect.provide(WorkspaceServerAnalyticsLayer),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({})
      ),
      Effect.runPromiseExit
    );

    expect(Exit.isSuccess(exit)).toBe(true);
  });
});
