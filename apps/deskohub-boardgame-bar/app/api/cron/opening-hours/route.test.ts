import { beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { GoogleCalendarAPIError } from "@deskohub/google-calendar";
import { Effect, Layer } from "effect";
import type { IOpeningHoursCalendarService } from "@/features/opening-hours/backend/opening-hours-calendar.service";
import { setBoardgameTestEnv } from "@/shared/testing/boardgame-test-env";
import { openingHoursTags } from "@/shared/utils/cache-tags";

setBoardgameTestEnv();

mock.module("server-only", () => ({}));

const revalidateTag = mock(() => undefined);
const nextCache = await import("next/cache");
mock.module("next/cache", () => ({ ...nextCache, revalidateTag }));

type WatchChanges = IOpeningHoursCalendarService["watchChanges"];

const watchChanges = mock<WatchChanges>((input) =>
  Effect.succeed({
    channelId: input.channelId,
    expiration: 1_785_902_400_000,
  })
);

const dailyMaintenanceIntervalSeconds = 24 * 60 * 60;

let GET: typeof import("./route").GET;

beforeAll(async () => {
  const { OpeningHoursCalendarService } = await import(
    "@/features/opening-hours/backend/opening-hours-calendar.service"
  );

  OpeningHoursCalendarService.Live = Layer.succeed(
    OpeningHoursCalendarService,
    {
      listExceptions: () => Effect.succeed([]),
      watchChanges,
    }
  );

  ({ GET } = await import("./route"));
});

const makeRequest = (authorization?: string) =>
  new Request("https://bar.example.test/api/cron/opening-hours?force=1", {
    ...(authorization && { headers: { authorization } }),
  });

describe("opening-hours midnight maintenance cron", () => {
  beforeEach(() => {
    revalidateTag.mockClear();
    watchChanges.mockClear();
  });

  test("rejects requests without the Vercel cron secret", async () => {
    const response = await GET(makeRequest());

    expect(response.status).toBe(401);
    expect(watchChanges).not.toHaveBeenCalled();
    expect(revalidateTag).not.toHaveBeenCalled();
  });

  test("renews the watch and expires the static page data", async () => {
    const response = await GET(
      makeRequest(`Bearer ${process.env.CRON_SECRET}`)
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      maintained: true,
      expiration: 1_785_902_400_000,
    });
    expect(watchChanges).toHaveBeenCalledTimes(1);
    expect(watchChanges.mock.calls[0]?.[0]).toMatchObject({
      webhookUrl:
        "https://bar.deskohub.cz/api/webhooks/google-calendar/opening-hours",
    });
    // The watch must outlive the daily renewal, so one missed run cannot lapse it.
    expect(watchChanges.mock.calls[0]?.[0].ttlSeconds).toBeGreaterThan(
      dailyMaintenanceIntervalSeconds
    );
    expect(watchChanges.mock.calls[0]?.[0].channelId).toMatch(
      /^[0-9a-f-]{36}$/u
    );
    expect(watchChanges.mock.calls[0]?.[0].webhookToken).toMatch(
      /^[0-9a-f]{64}$/u
    );
    expect(revalidateTag).toHaveBeenCalledWith(openingHoursTags.exceptions(), {
      expire: 0,
    });
  });

  test("reports provider registration failures", async () => {
    watchChanges.mockImplementationOnce(() =>
      Effect.fail(new GoogleCalendarAPIError({ operation: "events.watch" }))
    );

    const response = await GET(
      makeRequest(`Bearer ${process.env.CRON_SECRET}`)
    );

    expect(response.status).toBe(500);
    expect(revalidateTag).toHaveBeenCalledWith(openingHoursTags.exceptions(), {
      expire: 0,
    });
  });
});
