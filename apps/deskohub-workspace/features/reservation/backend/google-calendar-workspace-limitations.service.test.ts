import "@/shared/testing/workspace-test-env";
import "@/shared/polyfills/temporal";
import { describe, expect, mock, test } from "bun:test";
import {
  GoogleCalendarAPIError,
  type GoogleCalendarError,
  type GoogleCalendarEvent,
  type GoogleCalendarListEventsInput,
} from "@deskohub/google-calendar";
import { GoogleCalendarServiceMock } from "@deskohub/google-calendar/backend/service.mock";
import {
  GoogleCalendarWorkspaceLimitationsService,
  WorkspaceCalendarLimitation,
} from "@deskohub/workspace-backend/features/reservation/backend/google-calendar-workspace-limitations.service";
import { Effect, Layer, Schema } from "effect";
import {
  CalendarResourceConfig,
  salesCalendarIdSchema,
  workspaceLimitationsCalendarIdSchema,
} from "@/shared/backend/config/calendar-resource.config";

const workspaceLimitationsCalendarId = Schema.decodeUnknownSync(
  workspaceLimitationsCalendarIdSchema
)("workspace-limitations-calendar");
const salesCalendarId = Schema.decodeUnknownSync(salesCalendarIdSchema)(
  "sales-calendar"
);

const defaultQuery = { from: "2026-06-10", to: "2026-06-11" };

const listLimitations = (
  listEvents: (
    input: GoogleCalendarListEventsInput
  ) => Effect.Effect<GoogleCalendarEvent[], GoogleCalendarError>,
  query = defaultQuery
) =>
  Effect.gen(function* () {
    const service = yield* GoogleCalendarWorkspaceLimitationsService;
    return yield* service.listLimitations(query);
  }).pipe(
    Effect.provide(
      GoogleCalendarWorkspaceLimitationsService.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            GoogleCalendarServiceMock({ listEvents: mock(listEvents) }),
            Layer.succeed(CalendarResourceConfig, {
              workspaceLimitationsCalendarId,
              salesCalendarId,
            })
          )
        )
      )
    )
  );

const runWithEvents = async (
  events: readonly GoogleCalendarEvent[],
  query = defaultQuery,
  onListEvents?: (input: GoogleCalendarListEventsInput) => void
) =>
  listLimitations((input) => {
    onListEvents?.(input);
    return Effect.succeed([...events]);
  }, query).pipe(Effect.runPromise);

const fullDayOn10June = {
  start: { date: "2026-06-10" },
  end: { date: "2026-06-11" },
} satisfies Pick<GoogleCalendarEvent, "start" | "end">;

describe("GoogleCalendarWorkspaceLimitationsService", () => {
  test("translates description markers into workspace limitations", async () => {
    const limitations = await runWithEvents([
      {
        id: "partial-event",
        status: "confirmed",
        summary: "Community meetup",
        description: "[workspace:partial]",
        start: {
          dateTime: "2026-06-10T12:00:00+02:00",
          timeZone: "Europe/Prague",
        },
        end: {
          dateTime: "2026-06-10T13:00:00+02:00",
          timeZone: "Europe/Prague",
        },
      },
      {
        id: "full-event",
        status: "confirmed",
        summary: "Closed for maintenance",
        description: "Internal note [workspace:full]",
        start: {
          dateTime: "2026-06-11T12:00:00+02:00",
          timeZone: "Europe/Prague",
        },
        end: {
          dateTime: "2026-06-11T13:00:00+02:00",
          timeZone: "Europe/Prague",
        },
      },
    ]);

    expect(limitations).toEqual([
      WorkspaceCalendarLimitation.PartiallyOccupied({
        date: "2026-06-10",
        startsAt: "12:00",
        endsAt: "13:00",
        sourceEventId: "partial-event",
        summary: "Community meetup",
      }),
      WorkspaceCalendarLimitation.FullyOccupied({
        date: "2026-06-11",
        sourceEventId: "full-event",
        summary: "Closed for maintenance",
      }),
    ]);
  });

  test("ignores usage markers outside event descriptions", async () => {
    const limitations = await runWithEvents([
      {
        id: "title-only-marker",
        status: "confirmed",
        summary: "[workspace:full]",
        start: { date: "2026-06-11" },
        end: { date: "2026-06-12" },
      },
    ]);

    expect(limitations).toEqual([]);
  });

  test("keeps each occupied day before a multi-day timed event ends at midnight", async () => {
    const limitations = await runWithEvents(
      [
        {
          id: "multi-day-full-midnight-event",
          status: "confirmed",
          description: "[workspace:full]",
          start: {
            dateTime: "2026-06-10T12:00:00+02:00",
            timeZone: "Europe/Prague",
          },
          end: {
            dateTime: "2026-06-12T00:00:00+02:00",
            timeZone: "Europe/Prague",
          },
        },
      ],
      { from: "2026-06-10", to: "2026-06-12" }
    );

    expect(limitations).toEqual([
      WorkspaceCalendarLimitation.FullyOccupied({
        date: "2026-06-10",
        sourceEventId: "multi-day-full-midnight-event",
      }),
      WorkspaceCalendarLimitation.FullyOccupied({
        date: "2026-06-11",
        sourceEventId: "multi-day-full-midnight-event",
      }),
    ]);
  });

  test("reads offset-less event times in the event time zone", async () => {
    const limitations = await runWithEvents(
      [
        {
          id: "offset-less-midnight-event",
          status: "confirmed",
          description: "[workspace:full]",
          start: {
            dateTime: "2026-06-10T12:00:00",
            timeZone: "Europe/Prague",
          },
          end: {
            dateTime: "2026-06-11T00:00:00",
            timeZone: "Europe/Prague",
          },
        },
      ],
      { from: "2026-06-10", to: "2026-06-11" }
    );

    expect(limitations).toEqual([
      WorkspaceCalendarLimitation.FullyOccupied({
        date: "2026-06-10",
        sourceEventId: "offset-less-midnight-event",
      }),
    ]);
  });

  test("treats midnight in Prague as end-exclusive", async () => {
    const limitations = await runWithEvents(
      [
        {
          id: "prague-midnight-event",
          status: "confirmed",
          description: "[workspace:full]",
          start: {
            dateTime: "2026-06-10T10:00:00Z",
          },
          end: {
            dateTime: "2026-06-10T22:00:00Z",
          },
        },
      ],
      { from: "2026-06-10", to: "2026-06-11" }
    );

    expect(limitations).toEqual([
      WorkspaceCalendarLimitation.FullyOccupied({
        date: "2026-06-10",
        sourceEventId: "prague-midnight-event",
      }),
    ]);
  });

  test("keeps the end day for timed events ending seconds after midnight", async () => {
    const limitations = await runWithEvents(
      [
        {
          id: "seconds-after-midnight-event",
          status: "confirmed",
          description: "[workspace:full]",
          start: {
            dateTime: "2026-06-10T12:00:00+02:00",
            timeZone: "Europe/Prague",
          },
          end: {
            dateTime: "2026-06-12T00:00:30+02:00",
            timeZone: "Europe/Prague",
          },
        },
      ],
      { from: "2026-06-10", to: "2026-06-12" }
    );

    expect(limitations).toEqual([
      WorkspaceCalendarLimitation.FullyOccupied({
        date: "2026-06-10",
        sourceEventId: "seconds-after-midnight-event",
      }),
      WorkspaceCalendarLimitation.FullyOccupied({
        date: "2026-06-11",
        sourceEventId: "seconds-after-midnight-event",
      }),
      WorkspaceCalendarLimitation.FullyOccupied({
        date: "2026-06-12",
        sourceEventId: "seconds-after-midnight-event",
      }),
    ]);
  });

  const partialClosure = (start: string, end: string): GoogleCalendarEvent => ({
    id: "partial-closure",
    status: "confirmed",
    description: "[workspace:partial]",
    start: { dateTime: start },
    end: { dateTime: end },
  });

  const listPartialDays = async (
    event: GoogleCalendarEvent,
    query: typeof defaultQuery
  ) =>
    (await runWithEvents([event], query)).map((limitation) =>
      limitation._tag === "PartiallyOccupied"
        ? [limitation.date, limitation.startsAt, limitation.endsAt]
        : [limitation.date]
    );

  test.each([
    {
      name: "a closure that runs past midnight",
      event: partialClosure(
        "2026-06-10T20:00:00+02:00",
        "2026-06-11T12:00:00+02:00"
      ),
      days: [
        ["2026-06-10", "20:00", "24:00"],
        ["2026-06-11", "00:00", "12:00"],
      ],
    },
    {
      name: "a closure over the year end",
      event: partialClosure(
        "2026-12-30T18:00:00+01:00",
        "2027-01-02T09:30:00+01:00"
      ),
      days: [
        ["2026-12-30", "18:00", "24:00"],
        ["2026-12-31", "00:00", "24:00"],
        ["2027-01-01", "00:00", "24:00"],
        ["2027-01-02", "00:00", "09:30"],
      ],
    },
    {
      name: "a closure that ends at midnight",
      event: partialClosure(
        "2026-12-24T14:00:00+01:00",
        "2026-12-25T00:00:00+01:00"
      ),
      days: [["2026-12-24", "14:00", "24:00"]],
    },
    {
      name: "a closure written in UTC",
      event: partialClosure("2026-12-23T23:30:00Z", "2026-12-24T23:30:00Z"),
      days: [
        ["2026-12-24", "00:30", "24:00"],
        ["2026-12-25", "00:00", "00:30"],
      ],
    },
    {
      name: "a closure over the night the clocks go back",
      event: partialClosure(
        "2026-10-24T20:00:00+02:00",
        "2026-10-25T12:00:00+01:00"
      ),
      days: [
        ["2026-10-24", "20:00", "24:00"],
        ["2026-10-25", "00:00", "12:00"],
      ],
    },
    {
      name: "a closure that begins on the day the clocks go forward",
      event: partialClosure(
        "2027-03-28T20:00:00+02:00",
        "2027-03-29T02:30:00+02:00"
      ),
      days: [
        ["2027-03-28", "20:00", "24:00"],
        ["2027-03-29", "00:00", "02:30"],
      ],
    },
  ])("announces every Prague day of $name", async ({ event, days }) => {
    expect(
      await listPartialDays(event, { from: "2026-06-01", to: "2027-03-31" })
    ).toEqual(days);
  });

  test("announces a later day of a closure that began before the queried range", async () => {
    expect(
      await listPartialDays(
        partialClosure(
          "2026-12-23T20:00:00+01:00",
          "2026-12-27T12:00:00+01:00"
        ),
        { from: "2026-12-25", to: "2026-12-25" }
      )
    ).toEqual([["2026-12-25", "00:00", "24:00"]]);
  });

  test("occupies the Prague days of a full closure written in UTC", async () => {
    const limitations = await runWithEvents(
      [
        {
          id: "utc-full-event",
          status: "confirmed",
          description: "[workspace:full]",
          start: { dateTime: "2026-12-23T23:00:00Z" },
          end: { dateTime: "2026-12-26T23:00:00Z" },
        },
      ],
      { from: "2026-12-20", to: "2026-12-31" }
    );

    expect(limitations.map(({ date }) => date)).toEqual([
      "2026-12-24",
      "2026-12-25",
      "2026-12-26",
    ]);
  });

  test("keeps all-day events end-exclusive", async () => {
    const limitations = await runWithEvents(
      [
        {
          id: "all-day-full-event",
          status: "confirmed",
          description: "[workspace:full]",
          start: { date: "2026-06-10" },
          end: { date: "2026-06-12" },
        },
      ],
      { from: "2026-06-10", to: "2026-06-12" }
    );

    expect(limitations).toEqual([
      WorkspaceCalendarLimitation.FullyOccupied({
        date: "2026-06-10",
        sourceEventId: "all-day-full-event",
      }),
      WorkspaceCalendarLimitation.FullyOccupied({
        date: "2026-06-11",
        sourceEventId: "all-day-full-event",
      }),
    ]);
  });

  test("skips cancelled events and events without an id", async () => {
    const limitations = await runWithEvents([
      {
        id: "cancelled-event",
        status: "cancelled",
        description: "[workspace:full]",
        ...fullDayOn10June,
      },
      {
        status: "confirmed",
        description: "[workspace:full]",
        ...fullDayOn10June,
      },
    ]);

    expect(limitations).toEqual([]);
  });

  test("falls back to the iCalendar UID and drops a blank summary", async () => {
    const limitations = await runWithEvents([
      {
        iCalUID: "ical-event-uid",
        status: "confirmed",
        summary: "   ",
        description: "  [WORKSPACE:FULL]  ",
        ...fullDayOn10June,
      },
    ]);

    expect(limitations).toEqual([
      WorkspaceCalendarLimitation.FullyOccupied({
        date: "2026-06-10",
        sourceEventId: "ical-event-uid",
      }),
    ]);
  });

  test("prefers the event id and trims the summary", async () => {
    const limitations = await runWithEvents([
      {
        id: "event-id",
        iCalUID: "ical-event-uid",
        status: "confirmed",
        summary: "  Closed  ",
        description: "[workspace:full]",
        ...fullDayOn10June,
      },
    ]);

    expect(limitations).toEqual([
      WorkspaceCalendarLimitation.FullyOccupied({
        date: "2026-06-10",
        sourceEventId: "event-id",
        summary: "Closed",
      }),
    ]);
  });

  test("treats an event marked both full and partial as full", async () => {
    const limitations = await runWithEvents([
      {
        id: "both-markers",
        status: "confirmed",
        description: "[workspace:partial] [workspace:full]",
        start: { dateTime: "2026-06-10T12:00:00+02:00" },
        end: { dateTime: "2026-06-10T13:00:00+02:00" },
      },
    ]);

    expect(limitations).toEqual([
      WorkspaceCalendarLimitation.FullyOccupied({
        date: "2026-06-10",
        sourceEventId: "both-markers",
      }),
    ]);
  });

  test("ignores events without a marker or a description", async () => {
    const limitations = await runWithEvents([
      {
        id: "unmarked-event",
        status: "confirmed",
        description: "Team lunch",
        ...fullDayOn10June,
      },
      { id: "undescribed-event", status: "confirmed", ...fullDayOn10June },
    ]);

    expect(limitations).toEqual([]);
  });

  test("ignores partial events without start and end times", async () => {
    const limitations = await runWithEvents([
      {
        id: "all-day-partial-event",
        status: "confirmed",
        description: "[workspace:partial]",
        ...fullDayOn10June,
      },
      {
        id: "open-ended-partial-event",
        status: "confirmed",
        description: "[workspace:partial]",
        start: { dateTime: "2026-06-10T12:00:00+02:00" },
      },
    ]);

    expect(limitations).toEqual([]);
  });

  test("occupies the start day of a full event without an end", async () => {
    const limitations = await runWithEvents([
      {
        id: "open-ended-full-event",
        status: "confirmed",
        description: "[workspace:full]",
        start: { dateTime: "2026-06-11T12:00:00+02:00" },
      },
      {
        id: "unscheduled-full-event",
        status: "confirmed",
        description: "[workspace:full]",
      },
    ]);

    expect(limitations).toEqual([
      WorkspaceCalendarLimitation.FullyOccupied({
        date: "2026-06-11",
        sourceEventId: "open-ended-full-event",
      }),
    ]);
  });

  test("drops limitations outside the queried range", async () => {
    const limitations = await runWithEvents(
      [
        {
          id: "long-full-event",
          status: "confirmed",
          description: "[workspace:full]",
          start: { date: "2026-06-09" },
          end: { date: "2026-06-13" },
        },
      ],
      { from: "2026-06-10", to: "2026-06-11" }
    );

    expect(limitations.map(({ date }) => date)).toEqual([
      "2026-06-10",
      "2026-06-11",
    ]);
  });

  test("reads the limitations calendar for the queried range", async () => {
    const requests: GoogleCalendarListEventsInput[] = [];
    await runWithEvents([], defaultQuery, (input) => requests.push(input));

    expect(requests).toEqual([
      { ...defaultQuery, calendarId: workspaceLimitationsCalendarId },
    ]);
  });

  test("fails with the calendar error when the events can't be read", async () => {
    const failure = new GoogleCalendarAPIError({
      operation: "listEvents",
      statusCode: 503,
    });

    const error = await listLimitations(() => Effect.fail(failure)).pipe(
      Effect.flip,
      Effect.runPromise
    );

    expect(error).toBe(failure);
  });
});
