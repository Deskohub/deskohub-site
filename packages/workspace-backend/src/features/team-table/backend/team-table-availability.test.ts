import { describe, expect, it, spyOn } from "bun:test";
import {
  DotyposCloudIdSchema,
  type DotyposTable,
  DotyposTableIdSchema,
} from "@deskohub/dotypos";
import {
  workspaceCoworkOpenSpaceTableTag,
  workspaceTableReservationTableTag,
} from "@deskohub/workspace-backend/features/checkout/backend/reservation/workspace-table-selection";
import { tableReservationSlotMinutes } from "@deskohub/workspace-domain/features/reservation/table-reservation-product";
import { getTableReservationInterval } from "@deskohub/workspace-domain/features/reservation/table-reservation-time";
import { localTimeSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Result } from "effect";
import {
  evaluateTeamTableDay,
  planAvailableTeamTable,
} from "./team-table-availability";
import type { TeamTableBooking } from "./team-table-plan";

const tableId = (value: string) => DotyposTableIdSchema.make(value);

const makeTable = (index: number, seats: number): DotyposTable => ({
  _cloudId: DotyposCloudIdSchema.make("cloud"),
  id: tableId(`table-${index}`),
  name: `Table ${index}`,
  seats: String(seats),
  display: true,
  enabled: true,
  tags: [workspaceTableReservationTableTag, workspaceCoworkOpenSpaceTableTag],
});

const makeProductionLikeInventory = (
  date: string,
  now: Temporal.Instant
): {
  readonly tables: readonly DotyposTable[];
  readonly bookings: readonly TeamTableBooking[];
  readonly fullyOccupiedDates: ReadonlySet<string>;
  readonly now: Temporal.Instant;
} => {
  const tables = Array.from({ length: 21 }, (_, index) =>
    makeTable(index + 1, index < 15 ? 4 : 6)
  );
  const bookings: TeamTableBooking[] = [
    {
      tableId: tableId("table-1"),
      kind: "team-table",
      interval: {
        startsAt: Temporal.Instant.from(`${date}T08:00:00Z`),
        endsAt: Temporal.Instant.from(`${date}T12:00:00Z`),
      },
    },
    {
      tableId: tableId("table-2"),
      kind: "team-table",
      interval: {
        startsAt: Temporal.Instant.from(`${date}T10:00:00Z`),
        endsAt: Temporal.Instant.from(`${date}T16:00:00Z`),
      },
    },
    {
      tableId: tableId("table-3"),
      kind: "shared",
      seats: 1,
      interval: {
        startsAt: Temporal.Instant.from(`${date}T09:00:00Z`),
        endsAt: Temporal.Instant.from(`${date}T17:00:00Z`),
      },
    },
    {
      tableId: tableId("table-4"),
      kind: "team-table",
      interval: {
        startsAt: Temporal.Instant.from(`${date}T14:00:00Z`),
        endsAt: Temporal.Instant.from(`${date}T20:00:00Z`),
      },
    },
  ];
  return {
    tables,
    bookings,
    fullyOccupiedDates: new Set(),
    now,
  };
};

describe("evaluateTeamTableDay", () => {
  it.each([
    ["2026-03-29", "2026-03-28T23:00:00Z", "2026-03-29T00:45:00Z"],
    ["2026-10-25", "2026-10-24T22:00:00Z", "2026-10-24T23:45:00Z"],
  ])(
    "finds the first valid end across the Prague clock change on %s",
    (day, midnight, quarterToTwo) => {
      const date = Temporal.PlainDate.from(day);
      const table = makeTable(1, 4);
      const inventory = {
        tables: [table],
        bookings: [
          {
            tableId: table.id,
            kind: "team-table" as const,
            interval: {
              startsAt: Temporal.Instant.from(midnight),
              endsAt: Temporal.Instant.from(quarterToTwo),
            },
          },
        ],
        fullyOccupiedDates: new Set<string>(),
        now: Temporal.Instant.from(midnight),
      };

      // The local times from 02:00 through 02:45 are missing or ambiguous.
      const first = Result.getOrThrow(
        evaluateTeamTableDay(inventory, date, 4, true)
      );
      using conversions = spyOn(
        Temporal.PlainDateTime.prototype,
        "toZonedDateTime"
      );
      const all = Result.getOrThrow(evaluateTeamTableDay(inventory, date, 4));
      const startTime = localTimeSchema.make("01:45");
      const endTime = localTimeSchema.make("03:00");
      expect(first.availableStarts).toEqual([startTime]);
      expect(first.availableEndsByStart).toEqual([
        { startTime, endTimes: [endTime] },
      ]);
      expect(all.availableStarts.slice(0, 2)).toEqual([startTime, endTime]);
      expect(all.availableEndsByStart[0]?.endTimes[0]).toBe(endTime);
      // Reuse even rejected boundaries across every possible start.
      expect(conversions.mock.calls.length).toBeLessThanOrEqual(
        (2 * 24 * 60) / tableReservationSlotMinutes
      );
    }
  );

  it("matches planAvailableTeamTable across normal, DST spring-forward, and DST fall-back days", () => {
    const cases = [
      {
        date: Temporal.PlainDate.from("2026-12-03"),
        now: Temporal.Instant.from("2026-12-03T09:00:00Z"),
      },
      {
        date: Temporal.PlainDate.from("2026-03-29"),
        now: Temporal.Instant.from("2026-03-28T12:00:00Z"),
      },
      {
        date: Temporal.PlainDate.from("2026-10-25"),
        now: Temporal.Instant.from("2026-10-24T12:00:00Z"),
      },
    ];

    for (const { date, now } of cases) {
      const table = makeTable(1, 4);
      const inventory = {
        tables: [table],
        bookings: [
          {
            tableId: table.id,
            kind: "team-table" as const,
            interval: {
              startsAt: Temporal.Instant.from(`${date}T12:00:00Z`),
              endsAt: Temporal.Instant.from(`${date}T14:00:00Z`),
            },
          },
        ],
        fullyOccupiedDates: new Set<string>(),
        now,
      };

      const result = evaluateTeamTableDay(inventory, date, 4);
      expect(Result.isSuccess(result)).toBe(true);
      if (!Result.isSuccess(result)) continue;

      const byStart = new Map(
        result.success.availableEndsByStart.map(({ startTime, endTimes }) => [
          startTime,
          new Set(endTimes),
        ])
      );

      for (const startTime of [
        "00:00",
        "01:45",
        "02:00",
        "03:00",
        "11:00",
        "23:00",
      ].map((value) => localTimeSchema.make(value))) {
        for (const endTime of [
          "00:00",
          "01:45",
          "02:00",
          "03:00",
          "12:00",
          "23:45",
        ].map((value) => localTimeSchema.make(value))) {
          const interval = getTableReservationInterval(
            date.toString(),
            startTime,
            endTime
          );
          const expected =
            interval !== null &&
            Result.getOrElse(
              planAvailableTeamTable(inventory, interval, 4),
              () => undefined
            ) !== undefined;
          const actual = byStart.get(startTime)?.has(endTime) ?? false;
          expect(actual).toBe(expected);
        }
      }
    }
  });

  it("stops extending slots into a fully occupied next date", () => {
    const date = Temporal.PlainDate.from("2026-12-03");
    const inventory = {
      tables: [makeTable(1, 4)],
      bookings: [],
      fullyOccupiedDates: new Set(["2026-12-04"]),
      now: Temporal.Instant.from("2026-12-03T09:00:00Z"),
    };

    const result = evaluateTeamTableDay(inventory, date, 4);
    expect(Result.isSuccess(result)).toBe(true);
    if (!Result.isSuccess(result)) return;

    const lateSlot = result.success.availableEndsByStart.find(
      ({ startTime }) => startTime === "23:00"
    );
    expect(lateSlot?.endTimes).toEqual(
      ["23:15", "23:30", "23:45", "00:00"].map((value) =>
        localTimeSchema.make(value)
      )
    );
  });

  it("evaluates a full 24/7 day with 21 tables without blocking the event loop", () => {
    const date = Temporal.PlainDate.from("2026-12-03");
    const inventory = makeProductionLikeInventory(
      "2026-12-03",
      Temporal.Instant.from("2026-12-03T09:00:00Z")
    );

    const startedAt = performance.now();
    const result = evaluateTeamTableDay(inventory, date, 4);
    const elapsedMs = performance.now() - startedAt;

    expect(Result.isSuccess(result)).toBe(true);
    expect(elapsedMs).toBeLessThan(200);
  });
});
