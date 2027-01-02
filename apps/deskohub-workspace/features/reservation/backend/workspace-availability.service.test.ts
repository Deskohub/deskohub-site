import assert from "node:assert/strict";
import "@/shared/testing/workspace-test-env";
import { describe, expect, mock, spyOn, test } from "bun:test";
import {
  DotyposReservationIdSchema,
  type DotyposReservationInterval,
  DotyposService,
} from "@deskohub/dotypos";
import type { Reservation, Table } from "@deskohub/dotypos/generated";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import {
  type Context,
  Effect,
  Layer,
  Logger,
  Option,
  References,
} from "effect";
import { TestClock } from "effect/testing";
import { CoworkPassesReleaseGate } from "@/features/passes/backend/cowork-passes-release-gate";
import "@/shared/polyfills/temporal";
import {
  GoogleCalendarWorkspaceLimitationsService,
  WorkspaceCalendarLimitation,
  type WorkspaceCalendarLimitation as WorkspaceCalendarLimitationType,
} from "@deskohub/workspace-backend/features/reservation/backend/google-calendar-workspace-limitations.service";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { workspaceCoworkCurrentTiers } from "@/features/checkout/product-catalog";
import {
  getMeetingRoomReservationDuration,
  type MeetingRoomReservationDurationKey,
} from "@/features/reservation/meeting-room-reservation-duration";
import { getMeetingRoomDayStartTimes } from "@/features/reservation/meeting-room-reservation-time";
import { TeamTableInventory } from "@/features/team-table/backend/team-table-inventory";
import { TeamTableReleaseGate } from "@/features/team-table/backend/team-table-release-gate";
import { expectScalarLogAnnotations } from "@/shared/testing/log-annotations.test-utils";
import {
  getPlainDatesBetween,
  plainDateStringSchema,
} from "@/shared/utils/temporal";
import {
  getMeetingRoomSelectionAvailabilityQuery,
  getTableAvailabilityQuery,
  parseWorkspaceAvailabilityQuery,
} from "../workspace-availability";
import {
  AdvisoryAvailabilityInventory,
  type AvailabilityInventory,
  makeProviderInventory,
} from "./availability-inventory";
import { decodeBookedReservation } from "./booked-reservation";
import type { WorkspaceAvailabilityService } from "./workspace-availability.service";

const testDate = "2099-06-10";
const nextTestDate = "2099-06-11";
const testStart = "2099-06-09T22:00:00Z";
const testEnd = "2099-06-10T22:00:00Z";

const makeTable = (input: {
  readonly id: string;
  readonly tags: readonly string[];
  readonly name?: string;
  readonly seats?: string;
  readonly display?: boolean;
  readonly enabled?: boolean;
}): Table => ({
  _cloudId: "cloud",
  display: true,
  enabled: true,
  name: input.name ?? input.id,
  seats: "1",
  ...input,
  tags: [...input.tags],
});

const makeReservation = (input: {
  readonly id?: string;
  readonly tableId: string;
  readonly status: Reservation["status"];
  readonly seats?: string;
  readonly startDate?: string;
  readonly endDate?: string;
}): Reservation => ({
  _branchId: "branch",
  _cloudId: "cloud",
  id: input.id,
  _tableId: input.tableId,
  startDate: input.startDate ?? testStart,
  endDate: input.endDate ?? testEnd,
  seats: input.seats ?? "1",
  status: input.status,
});

const defaultTables = [
  makeTable({ id: "basic-1", tags: ["tier:basic", "cowork:open-space"] }),
  makeTable({ id: "basic-2", tags: ["tier:basic", "cowork:open-space"] }),
  makeTable({ id: "plus-1", tags: ["tier:plus"] }),
  makeTable({
    id: "profi-27-qhd",
    tags: [
      "tier:profi",
      "cowork:reserved-desk",
      "monitor:count:2",
      "monitor:size:27",
      "monitor:resolution:qhd",
    ],
  }),
  makeTable({
    id: "profi-32-qhd",
    tags: [
      "tier:profi",
      "cowork:reserved-desk",
      "monitor:count:2",
      "monitor:size:32",
      "monitor:resolution:qhd",
    ],
  }),
  makeTable({
    id: "profi-27-4k",
    tags: [
      "tier:profi",
      "cowork:reserved-desk",
      "monitor:count:2",
      "monitor:size:27",
      "monitor:resolution:4k",
    ],
  }),
  makeTable({
    id: "profi-32-4k",
    tags: [
      "tier:profi",
      "cowork:reserved-desk",
      "monitor:count:2",
      "monitor:size:32",
      "monitor:resolution:4k",
    ],
  }),
] satisfies readonly Table[];

const runWithInventory = async <A>(
  effect: Effect.Effect<A, unknown, WorkspaceAvailabilityService>,
  input: {
    readonly teamTableOpen?: boolean;
    readonly tables?: readonly Table[];
    readonly reservations?: readonly Reservation[];
    /** Reservations in the shared snapshot; defaults to the live provider. */
    readonly advisoryReservations?: readonly Reservation[];
    readonly expiredHoldDotyposReservationIds?: readonly string[];
    readonly expiredHoldDotyposReservationIdsError?: boolean;
    readonly limitations?: readonly WorkspaceCalendarLimitationType[];
    readonly onReservationInterval?: (
      interval: DotyposReservationInterval
    ) => void;
    readonly onProviderRead?: (
      read: "tables" | "reservations" | "limitations"
    ) => void;
    /** Shared snapshot entries kept across runs; provider reads only on a miss. */
    readonly sharedSnapshots?: SharedSnapshots;
  } = {}
) => {
  const availability = await import("./workspace-availability.service");

  return effect.pipe(
    Effect.provide(
      availability.WorkspaceAvailabilityService.Default.pipe(
        Layer.provide(makeAdvisoryInventory(input)),
        Layer.provide(
          Layer.mergeAll(
            CoworkPassesReleaseGate.fromDecision(false),
            TeamTableReleaseGate.fromDecision(input.teamTableOpen ?? false),
            Layer.succeed(TeamTableInventory, (records) =>
              Effect.succeed(
                records.flatMap((record) => {
                  const tableId = record._tableId;
                  const interval = Option.getOrUndefined(
                    decodeBookedReservation(record).occupiedInterval
                  );
                  return tableId && interval
                    ? [{ tableId, interval, kind: "unknown" as const }]
                    : [];
                })
              )
            ),
            Layer.succeed(DotyposService, {
              // The provider inventory builds this effect once and runs it
              // per read, so the read is counted when it runs.
              getTables: mock(() =>
                Effect.sync(() => {
                  input.onProviderRead?.("tables");
                  return [...(input.tables ?? defaultTables)];
                })
              ),
              listActiveReservationsOverlapping: mock((interval) => {
                input.onProviderRead?.("reservations");
                input.onReservationInterval?.(interval);
                // The real Dotypos API only returns reservations overlapping
                // the requested interval; mirror that so a wrongly narrowed
                // inventory request cannot silently pass these tests.
                const intervalStart = interval.startDate.getTime();
                const intervalEnd = interval.endDate.getTime();
                return Effect.succeed(
                  (input.reservations ?? []).filter((reservation) => {
                    const start = new Date(reservation.startDate).getTime();
                    const end = new Date(reservation.endDate).getTime();
                    return start < intervalEnd && end > intervalStart;
                  })
                );
              }),
            }),
            Layer.succeed(GoogleCalendarWorkspaceLimitationsService, {
              listLimitations: mock(() => {
                input.onProviderRead?.("limitations");
                return Effect.succeed([...(input.limitations ?? [])]);
              }),
            }),
            Layer.mock(WorkspaceReservationRepository, {
              selectLocalTableCapacity: () => Effect.succeed([]),
              selectTeamTableDotyposReservationIds: () => Effect.succeed([]),
              selectPendingPassDayCapacity: () => Effect.succeed([]),
              selectExpiredHoldDotyposReservationIds: mock(() => {
                if (input.expiredHoldDotyposReservationIdsError) {
                  return Effect.fail(
                    new EffectDrizzleQueryError({
                      query:
                        "workspaceReservations.selectExpiredHoldDotyposReservationIds",
                      params: [],
                      cause: new Error("expired hold filter failed"),
                    })
                  );
                }

                return Effect.succeed(
                  (input.expiredHoldDotyposReservationIds ?? []).map((id) =>
                    DotyposReservationIdSchema.make(id)
                  )
                );
              }),
            })
          )
        )
      )
    ),
    Effect.runPromise
  );
};

test("the six-month Team Table calendar stops resolving times once a date has an opening", async () => {
  const { WorkspaceAvailabilityService } = await import(
    "./workspace-availability.service"
  );
  const query = getTableAvailabilityQuery({ today: "2027-01-11", seats: 4 });
  const calendar = Effect.gen(function* () {
    yield* TestClock.setTime(
      Temporal.Instant.from("2027-01-10T23:00:00Z").epochMilliseconds
    );
    const service = yield* WorkspaceAvailabilityService;
    return yield* service.getAvailability({ query });
  }).pipe(Effect.provide(TestClock.layer()));

  // Count conversions because production Node uses a slower Temporal polyfill.
  using conversions = spyOn(
    Temporal.PlainDateTime.prototype,
    "toZonedDateTime"
  );
  const result = await runWithInventory(calendar, {
    teamTableOpen: true,
    tables: [
      makeTable({
        id: "table-4",
        seats: "4",
        tags: ["cowork:open-space", "reservation:table"],
      }),
    ],
    reservations: [
      makeReservation({
        id: "spring-forward",
        tableId: "table-4",
        status: "CONFIRMED",
        // The entire 23-hour Prague day.
        startDate: "2027-03-27T23:00:00Z",
        endDate: "2027-03-28T22:00:00Z",
      }),
    ],
  });
  expect(result.unavailableDates).toEqual(["2027-03-28"]);
  const days = getPlainDatesBetween(
    Temporal.PlainDate.from(query.from),
    Temporal.PlainDate.from(query.to)
  );
  // Two boundaries per open day, with room to search the occupied day.
  expect(conversions.mock.calls.length).toBeLessThan(days.length * 4);
});

test("Team Table slots require an exact empty table through the 24/7 day", async () => {
  const { WorkspaceAvailabilityService } = await import(
    "./workspace-availability.service"
  );
  const slots = Effect.flatMap(WorkspaceAvailabilityService, (service) =>
    service.getTableSlots({
      query: {
        kind: "table",
        mode: "table-slots",
        date: plainDateStringSchema.make("2027-01-11"),
        seats: 4,
      },
    })
  );
  const clock = Effect.andThen(
    TestClock.setTime(
      Temporal.Instant.from("2027-01-01T10:00:00Z").epochMilliseconds
    ),
    slots
  ).pipe(Effect.provide(TestClock.layer()));
  const result = await runWithInventory(clock, {
    teamTableOpen: true,
    tables: [
      makeTable({
        id: "table-4",
        seats: "4",
        tags: ["cowork:open-space", "reservation:table"],
      }),
      makeTable({
        id: "table-6",
        seats: "6",
        tags: ["cowork:open-space", "reservation:table"],
      }),
    ],
    reservations: [
      makeReservation({
        id: "occupied",
        tableId: "table-4",
        status: "CONFIRMED",
        startDate: "2027-01-10T23:00:00Z",
        endDate: "2027-01-11T15:30:00Z",
      }),
      makeReservation({
        id: "occupied-6",
        tableId: "table-6",
        status: "CONFIRMED",
        startDate: "2027-01-10T23:00:00Z",
        endDate: "2027-01-11T15:30:00Z",
      }),
    ],
  });
  expect(result).toMatchObject({
    date: "2027-01-11",
    seats: 4,
    slotMinutes: 15,
    usableFrom: "00:00",
    usableUntil: null,
  });
  expect(result.availableStarts.at(0)).toBe("16:30");
  expect(result.availableStarts.at(-1)).toBe("23:45");
  expect(result.availableEndsByStart.at(0)?.endTimes).toContain("23:45");
});

/** The shared snapshot under test, the live provider by default. */
const makeAdvisoryInventory = ({
  advisoryReservations,
  sharedSnapshots,
}: {
  readonly advisoryReservations?: readonly Reservation[];
  readonly sharedSnapshots?: SharedSnapshots;
}) => {
  if (advisoryReservations) {
    return Layer.effect(
      AdvisoryAvailabilityInventory,
      Effect.map(makeProviderInventory, (inventory) => ({
        ...inventory,
        listActiveReservationsOverlapping: () =>
          Effect.succeed(advisoryReservations),
      }))
    );
  }
  if (sharedSnapshots) return makeSharedSnapshotInventory(sharedSnapshots);
  return AdvisoryAvailabilityInventory.Provider;
};

type SharedSnapshots = {
  tables?: Effect.Success<AdvisoryAvailabilityInventory["Service"]["tables"]>;
  readonly reservations: Map<
    string,
    Effect.Success<
      ReturnType<
        AdvisoryAvailabilityInventory["Service"]["listActiveReservationsOverlapping"]
      >
    >
  >;
  readonly limitations: Map<
    string,
    Effect.Success<
      ReturnType<AdvisoryAvailabilityInventory["Service"]["listLimitations"]>
    >
  >;
};

/**
 * Mirrors `SharedAvailabilityInventoryLive`: one cached entry per loader and
 * its exact arguments, loaded from the provider only on a miss. A read whose
 * bounds differ from an earlier one therefore costs another provider load.
 */
const makeSharedSnapshotInventory = (snapshots: SharedSnapshots) =>
  Layer.effect(
    AdvisoryAvailabilityInventory,
    Effect.map(
      makeProviderInventory,
      (provider: AvailabilityInventory) =>
        ({
          tables: Effect.suspend(() =>
            snapshots.tables !== undefined
              ? Effect.succeed(snapshots.tables)
              : provider.tables.pipe(
                  Effect.tap((value) =>
                    Effect.sync(() => {
                      snapshots.tables = value;
                    })
                  )
                )
          ),
          listActiveReservationsOverlapping: ({ startDate, endDate }) => {
            const key = `loadSharedActiveReservations:${JSON.stringify({
              startsAt: startDate.toISOString(),
              endsAt: endDate.toISOString(),
            })}`;
            return Effect.suspend(() => {
              const cached = snapshots.reservations.get(key);
              return cached !== undefined
                ? Effect.succeed(cached)
                : provider
                    .listActiveReservationsOverlapping({ startDate, endDate })
                    .pipe(
                      Effect.tap((value) =>
                        Effect.sync(() =>
                          snapshots.reservations.set(key, value)
                        )
                      )
                    );
            });
          },
          listLimitations: (query) => {
            const key = `loadSharedLimitations:${JSON.stringify(query)}`;
            return Effect.suspend(() => {
              const cached = snapshots.limitations.get(key);
              return cached !== undefined
                ? Effect.succeed(cached)
                : provider
                    .listLimitations(query)
                    .pipe(
                      Effect.tap((value) =>
                        Effect.sync(() => snapshots.limitations.set(key, value))
                      )
                    );
            });
          },
        }) satisfies Context.Service.Shape<typeof AdvisoryAvailabilityInventory>
    )
  );

type CapturedLog = {
  readonly message: readonly unknown[];
  readonly annotations: Context.Service.Shape<
    typeof References.CurrentLogAnnotations
  >;
};

const captureLogs = (logs: CapturedLog[]) =>
  Logger.make((options) => {
    logs.push({
      message: Array.isArray(options.message)
        ? options.message
        : [options.message],
      annotations: options.fiber.getRef(References.CurrentLogAnnotations),
    });
  });

const getAvailability = (input: {
  readonly date?: string;
  readonly from?: string;
  readonly startsAt?: string;
  readonly endsAt?: string;
  readonly to?: string;
  readonly kind?: "cowork" | "meeting-room" | "office";
  readonly seats?: number;
  readonly entryTier?: "open-space" | "reserved-desk";
  readonly monitorOption?: "2x27-qhd" | "2x32-qhd" | "2x27-4k" | "2x32-4k";
  readonly stay?: "day" | "overnight";
  readonly tables?: readonly Table[];
  readonly reservations?: readonly Reservation[];
  readonly advisoryReservations?: readonly Reservation[];
  readonly expiredHoldDotyposReservationIds?: readonly string[];
  readonly expiredHoldDotyposReservationIdsError?: boolean;
  readonly limitations?: readonly WorkspaceCalendarLimitationType[];
  readonly onReservationInterval?: (
    interval: DotyposReservationInterval
  ) => void;
  readonly logs?: CapturedLog[];
}) =>
  runWithInventory(
    Effect.gen(function* () {
      const availability = yield* Effect.promise(
        () => import("./workspace-availability.service")
      );
      const service = yield* availability.WorkspaceAvailabilityService;
      const baseQuery = {
        from: input.from ?? testDate,
        to: input.to ?? testDate,
      };

      if (input.kind === "meeting-room") {
        return yield* service.getAvailability({
          query: {
            ...baseQuery,
            kind: "meeting-room",
            startsAt: input.startsAt,
            endsAt: input.endsAt,
          },
        });
      }

      if (input.kind === "office") {
        return yield* service.getAvailability({
          query: {
            ...baseQuery,
            kind: "office",
            startsAt: input.startsAt,
            endsAt: input.endsAt,
            seats: input.seats,
          },
        });
      }

      return yield* service.getAvailability({
        query: {
          ...baseQuery,
          kind: "cowork",
          date: input.date,
          entryTier: input.entryTier,
          monitorOption: input.monitorOption,
          stay: input.stay,
        },
      });
    }).pipe(Effect.provide(Logger.layer([captureLogs(input.logs ?? [])]))),
    input
  );

const getReplacementAvailability = (input: {
  readonly excludedDotyposReservationId: string;
  readonly isPaid?: boolean;
  readonly entryTier?: "open-space" | "reserved-desk";
  readonly reservations: readonly Reservation[];
  readonly tables: readonly Table[];
}) =>
  runWithInventory(
    Effect.gen(function* () {
      const availability = yield* Effect.promise(
        () => import("./workspace-availability.service")
      );
      const service = yield* availability.WorkspaceAvailabilityService;
      return yield* service.getAvailability({
        query: {
          kind: "cowork",
          from: testDate,
          to: testDate,
          date: testDate,
          entryTier: input.entryTier ?? "open-space",
        },
        occupancyExclusion: {
          dotyposReservationId: input.excludedDotyposReservationId,
          isPaidNow: Effect.succeed(input.isPaid ?? false),
        },
      });
    }),
    input
  );

describe("WorkspaceAvailabilityService", () => {
  test("fails when an eligible table has an invalid seat capacity", async () => {
    await expect(
      getAvailability({
        date: testDate,
        entryTier: "open-space",
        tables: [
          makeTable({
            id: "invalid-basic",
            tags: ["tier:basic", "cowork:open-space"],
            seats: "not-a-number",
          }),
        ],
      })
    ).rejects.toMatchObject({ _tag: "InvalidDotyposTableSeats" });
  });

  test("loads only the active reservation interval covering Prague dates", async () => {
    let interval: DotyposReservationInterval | undefined;

    await getAvailability({
      from: "2026-03-29",
      onReservationInterval: (value) => {
        interval = value;
      },
      to: "2026-03-29",
    });

    expect(interval?.startDate.toISOString()).toBe("2026-03-28T23:00:00.000Z");
    expect(interval?.endDate.toISOString()).toBe("2026-03-29T22:00:00.000Z");
  });

  test("counts NEW reservations as occupied for selected monitor setup dates", async () => {
    const availability = await getAvailability({
      entryTier: "reserved-desk",
      monitorOption: "2x27-qhd",
      reservations: [
        makeReservation({ tableId: "profi-27-qhd", status: "NEW" }),
      ],
    });

    expect(availability.unavailableDates).toContain(testDate);
  });

  test("ignores CANCELLED reservations", async () => {
    const availability = await getAvailability({
      date: testDate,
      entryTier: "reserved-desk",
      monitorOption: "2x27-qhd",
      reservations: [
        makeReservation({ tableId: "profi-27-qhd", status: "CANCELLED" }),
      ],
    });

    expect(availability.unavailableDates).not.toContain(testDate);
    expect(availability.unavailableMonitorOptions).not.toContain("2x27-qhd");
  });

  test("ignores expired local holds that Dotypos still reports", async () => {
    const availability = await getAvailability({
      date: testDate,
      entryTier: "reserved-desk",
      monitorOption: "2x27-qhd",
      reservations: [
        makeReservation({
          id: "expired-dotypos-reservation-id",
          tableId: "profi-27-qhd",
          status: "NEW",
        }),
      ],
      expiredHoldDotyposReservationIds: ["expired-dotypos-reservation-id"],
    });

    expect(availability.unavailableDates).not.toContain(testDate);
    expect(availability.unavailableMonitorOptions).not.toContain("2x27-qhd");
  });

  test("excludes only the verified replacement hold from occupancy", async () => {
    const ownReservation = makeReservation({
      id: "own-dotypos-reservation-id",
      tableId: "basic-1",
      status: "NEW",
    });
    const tables = [
      makeTable({ id: "basic-1", tags: ["tier:basic", "cowork:open-space"] }),
    ];

    const onlyOwnHold = await getReplacementAvailability({
      excludedDotyposReservationId: "own-dotypos-reservation-id",
      reservations: [ownReservation],
      tables,
    });

    expect(onlyOwnHold.unavailableDates).not.toContain(testDate);
    expect(onlyOwnHold.unavailableCoworkTiers).not.toContain("open-space");

    const anotherHoldRemains = await getReplacementAvailability({
      excludedDotyposReservationId: "own-dotypos-reservation-id",
      reservations: [
        ownReservation,
        makeReservation({
          id: "another-dotypos-reservation-id",
          tableId: "basic-1",
          status: "NEW",
        }),
      ],
      tables,
    });

    expect(anotherHoldRemains.unavailableDates).toContain(testDate);
    expect(anotherHoldRemains.unavailableCoworkTiers).toContain("open-space");
  });

  test.each([
    { name: "an unpaid", isPaid: false, isTaken: true },
    { name: "a paid", isPaid: true, isTaken: false },
  ])(
    "counts $name own booking that Dotypos confirmed as taken: $isTaken",
    async ({ isPaid, isTaken }) => {
      const availability = await getReplacementAvailability({
        excludedDotyposReservationId: "confirmed-dotypos-reservation-id",
        isPaid,
        reservations: [
          makeReservation({
            id: "confirmed-dotypos-reservation-id",
            tableId: "basic-1",
            status: "CONFIRMED",
          }),
        ],
        tables: [
          makeTable({
            id: "basic-1",
            tags: ["tier:basic", "cowork:open-space"],
          }),
        ],
      });

      expect(availability.unavailableDates.includes(testDate)).toBe(isTaken);
      expect(availability.unavailableCoworkTiers.includes("open-space")).toBe(
        isTaken
      );
    }
  );

  test("falls back when expired local hold filtering fails", async () => {
    const availability = await getAvailability({
      date: testDate,
      entryTier: "reserved-desk",
      monitorOption: "2x27-qhd",
      reservations: [
        makeReservation({
          id: "expired-dotypos-reservation-id",
          tableId: "profi-27-qhd",
          status: "NEW",
        }),
      ],
      expiredHoldDotyposReservationIdsError: true,
    });

    expect(availability.unavailableDates).toContain(testDate);
    expect(availability.unavailableMonitorOptions).toContain("2x27-qhd");
  });

  test("marks a tier unavailable only when all matching tables are occupied", async () => {
    const oneBasicOccupied = await getAvailability({
      date: testDate,
      reservations: [makeReservation({ tableId: "basic-1", status: "NEW" })],
    });

    expect(oneBasicOccupied.unavailableCoworkTiers).not.toContain("open-space");

    const allBasicOccupied = await getAvailability({
      date: testDate,
      reservations: [
        makeReservation({ tableId: "basic-1", status: "NEW" }),
        makeReservation({ tableId: "basic-2", status: "CONFIRMED" }),
      ],
    });

    expect(allBasicOccupied.unavailableCoworkTiers).toContain("open-space");
  });

  test("keeps a table available until overlapping reservation seats reach capacity", async () => {
    const partiallyOccupied = await getAvailability({
      date: testDate,
      entryTier: "open-space",
      tables: [
        makeTable({
          id: "basic-1",
          tags: ["tier:basic", "cowork:open-space"],
          seats: "2",
        }),
      ],
      reservations: [
        makeReservation({ tableId: "basic-1", status: "NEW", seats: "1" }),
      ],
    });

    expect(partiallyOccupied.unavailableDates).not.toContain(testDate);
    expect(partiallyOccupied.unavailableCoworkTiers).not.toContain(
      "open-space"
    );

    const fullyOccupied = await getAvailability({
      date: testDate,
      entryTier: "open-space",
      tables: [
        makeTable({
          id: "basic-1",
          tags: ["tier:basic", "cowork:open-space"],
          seats: "2",
        }),
      ],
      reservations: [
        makeReservation({ tableId: "basic-1", status: "NEW", seats: "1" }),
        makeReservation({
          tableId: "basic-1",
          status: "CONFIRMED",
          seats: "1",
        }),
      ],
    });

    expect(fullyOccupied.unavailableDates).toContain(testDate);
    expect(fullyOccupied.unavailableCoworkTiers).toContain("open-space");
  });

  test("marks an office unavailable after any overlapping occupancy", async () => {
    const officeTable = makeTable({
      id: "office",
      tags: ["reservation:office"],
      seats: "8",
    });
    const query = {
      kind: "office" as const,
      startsAt: testStart,
      endsAt: testEnd,
      seats: 2,
      tables: [officeTable],
    };

    const empty = await getAvailability(query);
    const partiallyOccupied = await getAvailability({
      ...query,
      reservations: [
        makeReservation({
          tableId: "office",
          status: "CONFIRMED",
          seats: "1",
        }),
      ],
    });

    expect(empty.officeUnavailable).toBe(false);
    expect(partiallyOccupied.officeUnavailable).toBe(true);
  });

  test("returns occupied office dates without a selected interval or seats", async () => {
    const availability = await getAvailability({
      kind: "office",
      from: testDate,
      to: nextTestDate,
      tables: [
        makeTable({
          id: "office",
          tags: ["reservation:office"],
          seats: "8",
        }),
      ],
      reservations: [
        makeReservation({
          tableId: "office",
          status: "CONFIRMED",
          seats: "1",
          startDate: "2099-06-10T22:00:00Z",
          endDate: "2099-06-11T22:00:00Z",
        }),
      ],
    });

    expect(availability.unavailableDates).not.toContain(testDate);
    expect(availability.unavailableDates).toContain(nextTestDate);
  });

  test("marks a meeting room unavailable after any overlapping booking", async () => {
    const availability = await getAvailability({
      kind: "meeting-room",
      startsAt: "2099-06-10T08:00:00Z",
      endsAt: "2099-06-10T09:00:00Z",
      tables: [
        makeTable({
          id: "room-1",
          tags: ["reservation:meeting-room"],
          seats: "12",
        }),
      ],
      reservations: [
        makeReservation({ tableId: "room-1", status: "NEW", seats: "1" }),
      ],
    });

    expect(availability.unavailableDates).toContain(testDate);
    expect(availability.meetingRoomUnavailable).toBe(true);
  });

  test("logs inventory counts instead of inventory records", async () => {
    const logs: CapturedLog[] = [];
    await getAvailability({
      date: testDate,
      entryTier: "reserved-desk",
      monitorOption: "2x27-qhd",
      reservations: [
        makeReservation({ tableId: "basic-1", status: "NEW" }),
        makeReservation({
          id: "expired-dotypos-reservation-id",
          tableId: "profi-27-qhd",
          status: "NEW",
        }),
      ],
      expiredHoldDotyposReservationIds: ["expired-dotypos-reservation-id"],
      limitations: [
        WorkspaceCalendarLimitation.FullyOccupied({
          date: nextTestDate,
          sourceEventId: "calendar-next-full",
        }),
      ],
      logs,
    });

    const inventoryLogs = logs.filter(
      ({ annotations }) => "tableCount" in annotations
    );
    expect(inventoryLogs).toHaveLength(1);
    const [inventoryLog] = inventoryLogs;
    assert(inventoryLog);
    const { annotations } = inventoryLog;
    expect(annotations).toMatchObject({
      activeReservationCount: 1,
      dateCount: 1,
      limitationCount: 1,
      reservationCount: 2,
      tableCount: defaultTables.length,
    });
    expect(annotations).not.toHaveProperty("tables");
    expect(annotations).not.toHaveProperty("reservations");
    expect(annotations).not.toHaveProperty("limitations");
    expectScalarLogAnnotations(logs.map(({ annotations }) => annotations));
  });

  test("loads a meeting-room check from the previous date through every date a start on its date can occupy", async () => {
    const intervals: DotyposReservationInterval[] = [];
    const availability = await getAvailability({
      kind: "meeting-room",
      startsAt: "2099-06-10T08:00:00Z",
      endsAt: "2099-06-10T09:00:00Z",
      tables: [makeTable({ id: "room-1", tags: ["reservation:meeting-room"] })],
      limitations: [
        WorkspaceCalendarLimitation.PartiallyOccupied({
          date: testDate,
          startsAt: "14:00",
          endsAt: "17:00",
          sourceEventId: "calendar-partial",
        }),
        WorkspaceCalendarLimitation.PartiallyOccupied({
          date: nextTestDate,
          startsAt: "09:00",
          endsAt: "12:00",
          sourceEventId: "calendar-next-partial",
        }),
        WorkspaceCalendarLimitation.FullyOccupied({
          date: nextTestDate,
          sourceEventId: "calendar-next-full",
        }),
      ],
      onReservationInterval: (interval) => intervals.push(interval),
    });

    expect(
      intervals.map(({ startDate, endDate }) => [
        startDate.toISOString(),
        endDate.toISOString(),
      ])
    ).toEqual([["2099-06-08T22:00:00.000Z", "2099-06-11T22:00:00.000Z"]]);
    expect(availability.unavailableDates).toEqual([]);
    expect(availability.meetingRoomUnavailable).toBe(false);
    expect(availability.notices).toEqual([
      { date: testDate, startsAt: "14:00", endsAt: "17:00" },
    ]);
  });

  test("keeps non-selected range dates unavailable for cowork date picker", async () => {
    const availability = await getAvailability({
      date: testDate,
      to: nextTestDate,
      entryTier: "open-space",
      tables: [
        makeTable({ id: "basic-1", tags: ["tier:basic", "cowork:open-space"] }),
      ],
      reservations: [
        makeReservation({
          tableId: "basic-1",
          status: "NEW",
          startDate: "2099-06-10T22:00:00Z",
          endDate: "2099-06-11T22:00:00Z",
        }),
      ],
    });

    expect(availability.unavailableDates).not.toContain(testDate);
    expect(availability.unavailableDates).toContain(nextTestDate);
  });

  test("uses half-open interval overlap for selected availability", async () => {
    const backToBack = await getAvailability({
      kind: "meeting-room",
      startsAt: "2099-06-10T12:00:00Z",
      endsAt: "2099-06-10T14:00:00Z",
      tables: [makeTable({ id: "room-1", tags: ["reservation:meeting-room"] })],
      reservations: [
        makeReservation({
          tableId: "room-1",
          status: "NEW",
          startDate: "2099-06-10T06:00:00Z",
          endDate: "2099-06-10T12:00:00Z",
        }),
      ],
    });

    expect(backToBack.unavailableDates).not.toContain(testDate);
    expect(backToBack.meetingRoomUnavailable).toBe(false);

    const overlapping = await getAvailability({
      kind: "meeting-room",
      startsAt: "2099-06-10T12:00:00Z",
      endsAt: "2099-06-10T14:00:00Z",
      tables: [makeTable({ id: "room-1", tags: ["reservation:meeting-room"] })],
      reservations: [
        makeReservation({
          tableId: "room-1",
          status: "NEW",
          startDate: "2099-06-10T13:00:00Z",
          endDate: "2099-06-10T15:00:00Z",
        }),
      ],
    });

    expect(overlapping.unavailableDates).toContain(testDate);
    expect(overlapping.meetingRoomUnavailable).toBe(true);
  });

  test("ignores inactive, hidden, and untagged tables", async () => {
    const availability = await getAvailability({
      date: testDate,
      tables: [
        makeTable({
          id: "hidden",
          tags: ["tier:basic", "cowork:open-space"],
          display: false,
        }),
        makeTable({
          id: "disabled",
          tags: ["tier:basic", "cowork:open-space"],
          enabled: false,
        }),
        makeTable({ id: "online", tags: [] }),
      ],
    });

    expect(availability.unavailableCoworkTiers).toContain("open-space");
  });

  test("marks calendar fully occupied dates unavailable", async () => {
    const availability = await getAvailability({
      date: testDate,
      limitations: [
        WorkspaceCalendarLimitation.FullyOccupied({
          date: testDate,
          sourceEventId: "calendar-full",
        }),
      ],
    });

    expect(availability.unavailableDates).toContain(testDate);
    expect(availability.notices).toEqual([]);
  });

  test("lists every current cowork tier unavailable on a fully occupied selected date", async () => {
    const availability = await getAvailability({
      date: testDate,
      entryTier: "open-space",
      limitations: [
        WorkspaceCalendarLimitation.FullyOccupied({
          date: testDate,
          sourceEventId: "calendar-full",
        }),
      ],
    });

    expect(availability.unavailableCoworkTiers).toEqual([
      ...workspaceCoworkCurrentTiers,
    ]);
  });

  test("returns calendar partial occupancy notices without blocking reservations", async () => {
    const availability = await getAvailability({
      date: testDate,
      limitations: [
        WorkspaceCalendarLimitation.PartiallyOccupied({
          date: testDate,
          startsAt: "14:00",
          endsAt: "17:00",
          sourceEventId: "calendar-partial",
          summary: "Community meetup [workspace:partial]",
        }),
      ],
    });

    expect(availability.unavailableDates).not.toContain(testDate);
    expect(availability.notices).toEqual([
      {
        date: testDate,
        startsAt: "14:00",
        endsAt: "17:00",
        summary: "Community meetup [workspace:partial]",
      },
    ]);
  });

  test("computes advisory availability from the shared snapshot", async () => {
    const availability = await getAvailability({
      date: testDate,
      monitorOption: "2x27-qhd",
      reservations: [],
      advisoryReservations: [
        makeReservation({ tableId: "profi-27-qhd", status: "NEW" }),
      ],
    });

    expect(availability.unavailableMonitorOptions).toContain("2x27-qhd");
  });

  test("ensures availability against live reservations, not the snapshot", async () => {
    const ensureAvailable = (input: {
      readonly reservations: readonly Reservation[];
      readonly advisoryReservations: readonly Reservation[];
    }) =>
      runWithInventory(
        Effect.result(
          Effect.gen(function* () {
            const availability = yield* Effect.promise(
              () => import("./workspace-availability.service")
            );
            const service = yield* availability.WorkspaceAvailabilityService;
            return yield* service.ensureAvailable({
              kind: "cowork",
              date: testDate,
              entryTier: "reserved-desk",
              monitorOption: "2x27-qhd",
            });
          })
        ),
        input
      );
    const occupied = [
      makeReservation({ tableId: "profi-27-qhd", status: "NEW" }),
    ];

    const bookedSinceSnapshot = await ensureAvailable({
      reservations: occupied,
      advisoryReservations: [],
    });
    const freedSinceSnapshot = await ensureAvailable({
      reservations: [],
      advisoryReservations: occupied,
    });

    expect(bookedSinceSnapshot._tag).toBe("Failure");
    expect(freedSinceSnapshot._tag).toBe("Success");
  });

  test("rejects an occupied historical Profi monitor setup while another setup is free", async () => {
    const results = await runWithInventory(
      Effect.gen(function* () {
        const availability = yield* Effect.promise(
          () => import("./workspace-availability.service")
        );
        const service = yield* availability.WorkspaceAvailabilityService;
        const purchasedSetup = yield* Effect.result(
          service.ensureAvailable({
            kind: "cowork",
            date: testDate,
            entryTier: "profi",
            monitorOption: "2x27-qhd",
          })
        );
        const availableAlternative = yield* Effect.result(
          service.ensureAvailable({
            kind: "cowork",
            date: testDate,
            entryTier: "profi",
            monitorOption: "2x32-qhd",
          })
        );

        return { purchasedSetup, availableAlternative };
      }),
      {
        reservations: [
          makeReservation({ tableId: "profi-27-qhd", status: "NEW" }),
        ],
      }
    );

    expect(results.purchasedSetup._tag).toBe("Failure");
    if (results.purchasedSetup._tag === "Failure") {
      expect(results.purchasedSetup.failure._tag).toBe(
        "WorkspaceTableUnavailableError"
      );
      expect(results.purchasedSetup.failure.reservation).toEqual({
        kind: "cowork",
        entryTier: "profi",
        monitorOption: "2x27-qhd",
      });
    }
    expect(results.availableAlternative._tag).toBe("Success");
  });

  test("describes an unavailable meeting-room reservation with its kind", async () => {
    const result = await runWithInventory(
      Effect.result(
        Effect.gen(function* () {
          const availability = yield* Effect.promise(
            () => import("./workspace-availability.service")
          );
          const service = yield* availability.WorkspaceAvailabilityService;
          return yield* service.ensureAvailable({
            kind: "meeting-room",
            startsAt: "2099-06-10T08:00:00Z",
            endsAt: "2099-06-10T09:00:00Z",
          });
        })
      ),
      {
        tables: [
          makeTable({
            id: "room-1",
            tags: ["reservation:meeting-room"],
            seats: "12",
          }),
        ],
        reservations: [
          makeReservation({ tableId: "room-1", status: "NEW", seats: "1" }),
        ],
      }
    );

    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") {
      expect(result.failure.reservation).toEqual({ kind: "meeting-room" });
    }
  });

  test("fails ensureAvailable when calendar marks the date fully occupied", async () => {
    const result = await runWithInventory(
      Effect.result(
        Effect.gen(function* () {
          const availability = yield* Effect.promise(
            () => import("./workspace-availability.service")
          );
          const service = yield* availability.WorkspaceAvailabilityService;
          return yield* service.ensureAvailable({
            kind: "cowork",
            date: testDate,
            entryTier: "open-space",
          });
        })
      ),
      {
        limitations: [
          WorkspaceCalendarLimitation.FullyOccupied({
            date: testDate,
            sourceEventId: "calendar-full",
          }),
        ],
      }
    );

    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") {
      expect(result.failure._tag).toBe("WorkspaceTableUnavailableError");
      expect(result.failure.reservation).toEqual({
        kind: "cowork",
        entryTier: "open-space",
      });
    }
  });

  test("fails ensureAvailable when an overnight interval touches a fully occupied date", async () => {
    const result = await runWithInventory(
      Effect.result(
        Effect.gen(function* () {
          const availability = yield* Effect.promise(
            () => import("./workspace-availability.service")
          );
          const service = yield* availability.WorkspaceAvailabilityService;
          return yield* service.ensureAvailable({
            kind: "meeting-room",
            startsAt: "2099-06-10T20:00:00Z",
            endsAt: "2099-06-11T00:00:00Z",
          });
        })
      ),
      {
        tables: [
          makeTable({ id: "room-1", tags: ["reservation:meeting-room"] }),
        ],
        limitations: [
          WorkspaceCalendarLimitation.FullyOccupied({
            date: nextTestDate,
            sourceEventId: "calendar-full-next-day",
          }),
        ],
      }
    );

    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") {
      expect(result.failure._tag).toBe("WorkspaceTableUnavailableError");
      expect(result.failure.date).toBe(nextTestDate);
      expect(result.failure.reservation).toEqual({ kind: "meeting-room" });
    }
  });

  test("does not shift overnight availability checks onto the following night", async () => {
    const result = await runWithInventory(
      Effect.result(
        Effect.gen(function* () {
          const availability = yield* Effect.promise(
            () => import("./workspace-availability.service")
          );
          const service = yield* availability.WorkspaceAvailabilityService;
          return yield* service.ensureAvailable({
            kind: "meeting-room",
            startsAt: "2099-06-10T20:00:00Z",
            endsAt: "2099-06-11T00:00:00Z",
          });
        })
      ),
      {
        tables: [
          makeTable({ id: "room-1", tags: ["reservation:meeting-room"] }),
        ],
        reservations: [
          makeReservation({
            tableId: "room-1",
            status: "NEW",
            startDate: "2099-06-11T20:00:00Z",
            endDate: "2099-06-12T00:00:00Z",
          }),
        ],
      }
    );

    expect(result._tag).toBe("Success");
  });

  test("ignores reservations after a multi-day meeting-room interval", async () => {
    const result = await runWithInventory(
      Effect.result(
        Effect.gen(function* () {
          const availability = yield* Effect.promise(
            () => import("./workspace-availability.service")
          );
          const service = yield* availability.WorkspaceAvailabilityService;
          return yield* service.ensureAvailable({
            kind: "meeting-room",
            startsAt: "2099-06-10T08:00:00Z",
            endsAt: "2099-06-11T08:00:00Z",
          });
        })
      ),
      {
        tables: [
          makeTable({
            id: "room-1",
            tags: ["reservation:meeting-room"],
            seats: "12",
          }),
        ],
        reservations: [
          makeReservation({
            tableId: "room-1",
            status: "NEW",
            startDate: "2099-06-11T12:00:00Z",
            endDate: "2099-06-11T13:00:00Z",
          }),
        ],
      }
    );

    expect(result._tag).toBe("Success");
  });
});

// Prague-local times for 2099-06-10 (CEST, UTC+2): midnight is 22:00Z of the
// previous day, 08:00 is 06:00Z, 16:00 is 14:00Z, 17:00 is 15:00Z, 18:00 is
// 16:00Z, and 20:00 is 18:00Z.
const coworkOfferTables = [
  makeTable({ id: "open-1", tags: ["cowork:open-space"] }),
  makeTable({ id: "desk-1", tags: ["cowork:reserved-desk"] }),
  makeTable({
    id: "ws-qhd",
    tags: [
      "cowork:reserved-desk",
      "monitor:count:2",
      "monitor:size:27",
      "monitor:resolution:qhd",
    ],
  }),
];

describe("WorkspaceAvailabilityService cowork offer intervals", () => {
  test("requires a workstation when a bare Reserved Desk is unavailable", async () => {
    const availability = await getAvailability({
      date: testDate,
      entryTier: "reserved-desk",
      tables: coworkOfferTables,
      reservations: [
        makeReservation({
          tableId: "desk-1",
          status: "CONFIRMED",
          startDate: testStart,
          endDate: testEnd,
        }),
      ],
    });

    expect(availability.unavailableDates).toContain(testDate);
    expect(availability.reservedDeskWorkstationRequiredDates).toEqual([
      testDate,
    ]);
  });

  test("finds an available monitor configuration later in the catalog", async () => {
    const bareDesk = makeTable({
      id: "bare-desk",
      tags: ["cowork:reserved-desk"],
    });
    const availability = await getAvailability({
      date: testDate,
      entryTier: "reserved-desk",
      tables: [...defaultTables, bareDesk],
      reservations: [
        makeReservation({ tableId: "bare-desk", status: "NEW" }),
        makeReservation({ tableId: "profi-27-qhd", status: "NEW" }),
        makeReservation({ tableId: "profi-32-qhd", status: "CONFIRMED" }),
        makeReservation({ tableId: "profi-27-4k", status: "NEW" }),
      ],
    });

    expect(availability.reservedDeskWorkstationRequiredDates).toEqual([
      testDate,
    ]);
  });

  test("does not require a workstation when every exact monitor configuration is full", async () => {
    const bareDesk = makeTable({
      id: "bare-desk",
      tags: ["cowork:reserved-desk"],
    });
    const availability = await getAvailability({
      date: testDate,
      entryTier: "reserved-desk",
      tables: [...defaultTables, bareDesk],
      reservations: [
        makeReservation({ tableId: "bare-desk", status: "NEW" }),
        makeReservation({ tableId: "profi-27-qhd", status: "NEW" }),
        makeReservation({ tableId: "profi-32-qhd", status: "NEW" }),
        makeReservation({ tableId: "profi-27-4k", status: "NEW" }),
        makeReservation({ tableId: "profi-32-4k", status: "NEW" }),
      ],
    });

    expect(availability.reservedDeskWorkstationRequiredDates).not.toContain(
      testDate
    );
  });

  test("does not require a workstation while a bare Reserved Desk is available", async () => {
    const availability = await getAvailability({
      date: testDate,
      entryTier: "reserved-desk",
      tables: coworkOfferTables,
    });

    expect(availability.unavailableDates).not.toContain(testDate);
    expect(availability.reservedDeskWorkstationRequiredDates).not.toContain(
      testDate
    );
  });

  test("does not require a workstation on a fully occupied calendar date", async () => {
    const availability = await getAvailability({
      date: testDate,
      entryTier: "reserved-desk",
      tables: coworkOfferTables,
      reservations: [makeReservation({ tableId: "desk-1", status: "NEW" })],
      limitations: [
        WorkspaceCalendarLimitation.FullyOccupied({
          date: testDate,
          sourceEventId: "calendar-full",
        }),
      ],
    });

    expect(availability.unavailableDates).toContain(testDate);
    expect(availability.reservedDeskWorkstationRequiredDates).not.toContain(
      testDate
    );
  });

  test("closes an Open Space date for evening occupancy of its only desk", async () => {
    const availability = await getAvailability({
      date: testDate,
      entryTier: "open-space",
      tables: [
        makeTable({
          id: "shared-bare-desk",
          tags: ["cowork:open-space", "cowork:reserved-desk"],
        }),
        makeTable({
          id: "workstation",
          tags: [
            "cowork:reserved-desk",
            "monitor:count:2",
            "monitor:size:27",
            "monitor:resolution:qhd",
          ],
        }),
      ],
      reservations: [
        makeReservation({
          tableId: "shared-bare-desk",
          status: "NEW",
          startDate: "2099-06-10T15:00:00Z",
          endDate: "2099-06-10T16:00:00Z",
        }),
      ],
    });

    expect(availability.unavailableDates).toContain(testDate);
    expect(availability.reservedDeskWorkstationRequiredDates).toEqual([
      testDate,
    ]);
  });

  test("excludes only a replacement hold while counting unrelated Reserved Desk holds", async () => {
    const ownHold = makeReservation({
      id: "own-reservation-id",
      tableId: "desk-1",
      status: "NEW",
    });
    const input = {
      excludedDotyposReservationId: "own-reservation-id",
      entryTier: "reserved-desk" as const,
      tables: coworkOfferTables,
    };
    const onlyOwnHold = await getReplacementAvailability({
      ...input,
      reservations: [ownHold],
    });
    const unrelatedHoldRemains = await getReplacementAvailability({
      ...input,
      reservations: [
        ownHold,
        makeReservation({
          id: "unrelated-reservation-id",
          tableId: "desk-1",
          status: "NEW",
        }),
      ],
    });

    expect(onlyOwnHold.reservedDeskWorkstationRequiredDates).not.toContain(
      testDate
    );
    expect(unrelatedHoldRemains.reservedDeskWorkstationRequiredDates).toEqual([
      testDate,
    ]);
  });

  test("keeps reserved-desk available when bare desks are occupied but a workstation configuration is free", async () => {
    const bareDeskOccupied = await getAvailability({
      date: testDate,
      tables: coworkOfferTables,
      reservations: [
        makeReservation({
          tableId: "desk-1",
          status: "CONFIRMED",
          startDate: testStart,
          endDate: testEnd,
        }),
      ],
    });

    expect(bareDeskOccupied.unavailableCoworkTiers).not.toContain(
      "reserved-desk"
    );
    expect(bareDeskOccupied.unavailableMonitorOptions).not.toContain(
      "2x27-qhd"
    );
    // Configurations without any configured table stay unavailable.
    expect(bareDeskOccupied.unavailableMonitorOptions).toEqual([
      "2x32-qhd",
      "2x27-4k",
      "2x32-4k",
    ]);

    // Explicit selections against the same inventory: the selected bare
    // reserved-desk offer is unavailable, while the selected free
    // workstation configuration stays bookable on the date.
    const selectedBareDesk = await getAvailability({
      date: testDate,
      entryTier: "reserved-desk",
      tables: coworkOfferTables,
      reservations: [
        makeReservation({
          tableId: "desk-1",
          status: "CONFIRMED",
          startDate: testStart,
          endDate: testEnd,
        }),
      ],
    });

    expect(selectedBareDesk.unavailableDates).toContain(testDate);

    const selectedWorkstation = await getAvailability({
      date: testDate,
      entryTier: "reserved-desk",
      monitorOption: "2x27-qhd",
      tables: coworkOfferTables,
      reservations: [
        makeReservation({
          tableId: "desk-1",
          status: "CONFIRMED",
          startDate: testStart,
          endDate: testEnd,
        }),
      ],
    });

    expect(selectedWorkstation.unavailableDates).not.toContain(testDate);

    const workstationAlsoOccupied = await getAvailability({
      date: testDate,
      tables: coworkOfferTables,
      reservations: [
        makeReservation({
          tableId: "desk-1",
          status: "CONFIRMED",
          startDate: testStart,
          endDate: testEnd,
        }),
        makeReservation({
          tableId: "ws-qhd",
          status: "CONFIRMED",
          startDate: testStart,
          endDate: testEnd,
        }),
      ],
    });

    expect(workstationAlsoOccupied.unavailableCoworkTiers).toContain(
      "reserved-desk"
    );
    expect(workstationAlsoOccupied.unavailableMonitorOptions).toContain(
      "2x27-qhd"
    );
  });

  test("checks each monitor option independently against the reserved-desk interval", async () => {
    const availability = await getAvailability({
      date: testDate,
      tables: coworkOfferTables,
      reservations: [
        makeReservation({
          tableId: "ws-qhd",
          status: "NEW",
          startDate: testStart,
          endDate: testEnd,
        }),
      ],
    });

    expect(availability.unavailableMonitorOptions).toContain("2x27-qhd");
    expect(availability.unavailableCoworkTiers).not.toContain("reserved-desk");
  });

  test("does not let an evening open-space occupancy leak into the reserved-desk check", async () => {
    const availability = await getAvailability({
      date: testDate,
      tables: coworkOfferTables,
      reservations: [
        makeReservation({
          tableId: "open-1",
          status: "NEW",
          startDate: "2099-06-10T16:00:00Z",
          endDate: "2099-06-10T18:00:00Z",
        }),
      ],
    });

    expect(availability.unavailableCoworkTiers).toContain("open-space");
    expect(availability.unavailableCoworkTiers).not.toContain("reserved-desk");
  });

  test("closes Open Space for a selected reserved-desk query against evening-only Open Space occupancy", async () => {
    const availability = await getAvailability({
      date: testDate,
      entryTier: "reserved-desk",
      tables: coworkOfferTables,
      reservations: [
        makeReservation({
          tableId: "open-1",
          status: "NEW",
          startDate: "2099-06-10T16:00:00Z",
          endDate: "2099-06-10T18:00:00Z",
        }),
      ],
    });

    expect(availability.unavailableCoworkTiers).toContain("open-space");
  });

  test("marks a monitor option unavailable for a selected open-space query against evening-only workstation occupancy", async () => {
    const availability = await getAvailability({
      date: testDate,
      entryTier: "open-space",
      tables: coworkOfferTables,
      reservations: [
        makeReservation({
          tableId: "ws-qhd",
          status: "NEW",
          startDate: "2099-06-10T16:00:00Z",
          endDate: "2099-06-10T18:00:00Z",
        }),
      ],
    });

    expect(availability.unavailableMonitorOptions).toContain("2x27-qhd");
    expect(availability.unavailableDates).not.toContain(testDate);
  });

  test("keeps a bare query date available when bare offers are full but a workstation configuration is free", async () => {
    const availability = await getAvailability({
      date: testDate,
      tables: coworkOfferTables,
      reservations: [
        makeReservation({
          tableId: "open-1",
          status: "CONFIRMED",
          startDate: testStart,
          endDate: testEnd,
        }),
        makeReservation({
          tableId: "desk-1",
          status: "CONFIRMED",
          startDate: testStart,
          endDate: testEnd,
        }),
      ],
    });

    expect(availability.unavailableCoworkTiers).toContain("open-space");
    expect(availability.unavailableCoworkTiers).not.toContain("reserved-desk");
    expect(availability.unavailableDates).not.toContain(testDate);
  });

  test("marks a bare query date unavailable when only the Open Space table has morning-overlapping occupancy", async () => {
    const availability = await getAvailability({
      date: testDate,
      tables: [makeTable({ id: "open-1", tags: ["cowork:open-space"] })],
      reservations: [
        makeReservation({
          tableId: "open-1",
          status: "NEW",
          startDate: "2099-06-10T06:00:00Z",
          endDate: "2099-06-10T14:00:00Z",
        }),
      ],
    });

    expect(availability.unavailableCoworkTiers).toContain("open-space");
    expect(availability.unavailableDates).toContain(testDate);
  });

  test("does not let a selected open-space interval hide a full-day reserved-desk occupancy", async () => {
    const availability = await getAvailability({
      date: testDate,
      entryTier: "open-space",
      tables: [
        makeTable({ id: "open-1", tags: ["cowork:open-space"] }),
        makeTable({ id: "desk-1", tags: ["cowork:reserved-desk"] }),
      ],
      reservations: [
        makeReservation({
          tableId: "desk-1",
          status: "CONFIRMED",
          startDate: "2099-06-10T16:00:00Z",
          endDate: "2099-06-10T18:00:00Z",
        }),
      ],
    });

    expect(availability.unavailableCoworkTiers).not.toContain("open-space");
    expect(availability.unavailableCoworkTiers).toContain("reserved-desk");
  });

  test("blocks each offer only within its own interval", async () => {
    const morningOnOpenSpace = await getAvailability({
      date: testDate,
      tables: [
        makeTable({ id: "open-1", tags: ["cowork:open-space"] }),
        makeTable({ id: "desk-1", tags: ["cowork:reserved-desk"] }),
      ],
      reservations: [
        makeReservation({
          tableId: "open-1",
          status: "NEW",
          startDate: "2099-06-10T06:00:00Z",
          endDate: "2099-06-10T14:00:00Z",
        }),
      ],
    });

    expect(morningOnOpenSpace.unavailableCoworkTiers).toContain("open-space");
    expect(morningOnOpenSpace.unavailableCoworkTiers).not.toContain(
      "reserved-desk"
    );

    const morningOnReservedDesk = await getAvailability({
      date: testDate,
      tables: [
        makeTable({ id: "open-1", tags: ["cowork:open-space"] }),
        makeTable({ id: "desk-1", tags: ["cowork:reserved-desk"] }),
      ],
      reservations: [
        makeReservation({
          tableId: "desk-1",
          status: "NEW",
          startDate: "2099-06-10T06:00:00Z",
          endDate: "2099-06-10T14:00:00Z",
        }),
      ],
    });

    expect(morningOnReservedDesk.unavailableCoworkTiers).toContain(
      "reserved-desk"
    );
    expect(morningOnReservedDesk.unavailableCoworkTiers).not.toContain(
      "open-space"
    );
  });

  test("holds the midnight half-open boundary parity for open-space availability", async () => {
    // A reservation starting exactly at the next Prague midnight does not
    // occupy the 00:00-24:00 exclusive-end open-space interval.
    const startingAtMidnight = await getAvailability({
      date: testDate,
      tables: [makeTable({ id: "open-1", tags: ["cowork:open-space"] })],
      reservations: [
        makeReservation({
          tableId: "open-1",
          status: "NEW",
          startDate: "2099-06-10T22:00:00Z",
          endDate: "2099-06-11T02:00:00Z",
        }),
      ],
    });

    expect(startingAtMidnight.unavailableCoworkTiers).not.toContain(
      "open-space"
    );

    // A reservation in the last minutes before midnight still occupies it.
    const endingAtMidnight = await getAvailability({
      date: testDate,
      tables: [makeTable({ id: "open-1", tags: ["cowork:open-space"] })],
      reservations: [
        makeReservation({
          tableId: "open-1",
          status: "NEW",
          startDate: "2099-06-10T21:45:00Z",
          endDate: "2099-06-10T22:00:00Z",
        }),
      ],
    });

    expect(endingAtMidnight.unavailableCoworkTiers).toContain("open-space");
  });

  test("marks the selected open-space date unavailable for a morning occupancy", async () => {
    const availability = await getAvailability({
      date: testDate,
      entryTier: "open-space",
      tables: [makeTable({ id: "open-1", tags: ["cowork:open-space"] })],
      reservations: [
        makeReservation({
          tableId: "open-1",
          status: "NEW",
          startDate: "2099-06-10T06:00:00Z",
          endDate: "2099-06-10T14:00:00Z",
        }),
      ],
    });

    expect(availability.unavailableDates).toContain(testDate);
  });
});

describe("WorkspaceAvailabilityService meeting-room start times", () => {
  const meetingRoomTables = [
    makeTable({ id: "room-1", tags: ["reservation:meeting-room"] }),
  ];
  const longBefore = "2026-01-01T00:00:00Z";

  const getMeetingRoomStartTimes = (
    input: Parameters<typeof runWithInventory>[1] & {
      readonly date?: string;
      readonly duration: MeetingRoomReservationDurationKey;
      readonly now?: string;
      readonly excludedDotyposReservationId?: string;
    }
  ) =>
    runWithInventory(
      Effect.gen(function* () {
        const availability = yield* Effect.promise(
          () => import("./workspace-availability.service")
        );
        const service = yield* availability.WorkspaceAvailabilityService;
        yield* TestClock.setTime(
          Temporal.Instant.from(input.now ?? longBefore).epochMilliseconds
        );
        return yield* service.getMeetingRoomStartTimes({
          query: {
            kind: "meeting-room",
            mode: "start-times",
            date: plainDateStringSchema.make(input.date ?? testDate),
            duration: input.duration,
          },
          ...(input.excludedDotyposReservationId && {
            occupancyExclusion: {
              dotyposReservationId: DotyposReservationIdSchema.make(
                input.excludedDotyposReservationId
              ),
              isPaidNow: Effect.succeed(false),
            },
          }),
        });
      }).pipe(Effect.provide(TestClock.layer())),
      { tables: meetingRoomTables, ...input }
    );

  /** The single-interval check the form runs for a selected start. */
  const checkMeetingRoomStart = (
    input: Parameters<typeof runWithInventory>[1] & {
      readonly duration: MeetingRoomReservationDurationKey;
      readonly startDateTime: string;
      /** A range the request names, parsed as the availability route does. */
      readonly requestedRange?: { readonly from: string; readonly to: string };
    }
  ) =>
    runWithInventory(
      Effect.gen(function* () {
        const availability = yield* Effect.promise(
          () => import("./workspace-availability.service")
        );
        const service = yield* availability.WorkspaceAvailabilityService;
        const selectionQuery = getMeetingRoomSelectionAvailabilityQuery(input);
        if (!selectionQuery?.startsAt || !selectionQuery.endsAt) {
          return yield* Effect.die("Start books no interval");
        }
        const query = input.requestedRange
          ? Option.getOrThrow(
              parseWorkspaceAvailabilityQuery(
                new URLSearchParams({
                  kind: "meeting-room",
                  ...input.requestedRange,
                  startsAt: selectionQuery.startsAt,
                  endsAt: selectionQuery.endsAt,
                })
              )
            )
          : selectionQuery;
        return yield* service.getAvailability({ query });
      }),
      { tables: meetingRoomTables, ...input }
    );

  const startHours = (result: {
    readonly startTimes: ReadonlyArray<{ readonly startDateTime: string }>;
  }) => result.startTimes.map(({ startDateTime }) => startDateTime.slice(11));

  const allHoursExcept = (...excluded: readonly string[]) =>
    Array.from(
      { length: 24 },
      (_, hour) => `${String(hour).padStart(2, "0")}:00`
    ).filter((hour) => !excluded.includes(hour));

  // 10:00-12:00 in Prague.
  const lateMorningReservation = makeReservation({
    tableId: "room-1",
    status: "CONFIRMED",
    startDate: "2099-06-10T08:00:00Z",
    endDate: "2099-06-10T10:00:00Z",
  });

  test("returns each free start with the interval it books", async () => {
    const result = await getMeetingRoomStartTimes({ duration: "hour:1" });

    expect(result.date).toBe(testDate);
    expect(result.duration).toBe("hour:1");
    expect(startHours(result)).toEqual(allHoursExcept());
    expect(result.startTimes[0]).toEqual({
      startDateTime: "2099-06-10T00:00",
      startsAt: "2099-06-09T22:00:00Z",
      endsAt: "2099-06-09T23:00:00Z",
      earlySetupAvailable: true,
    });
  });

  test("leaves out starts whose interval overlaps a reservation", async () => {
    const oneHour = await getMeetingRoomStartTimes({
      duration: "hour:1",
      reservations: [lateMorningReservation],
    });
    const fourHours = await getMeetingRoomStartTimes({
      duration: "hour:4",
      reservations: [lateMorningReservation],
    });

    // Back-to-back bookings stay free: the interval end is exclusive.
    expect(startHours(oneHour)).toEqual(allHoursExcept("10:00", "11:00"));
    expect(startHours(fourHours)).toEqual(
      allHoursExcept("07:00", "08:00", "09:00", "10:00", "11:00")
    );
  });

  test("lists each taken start in order, with the interval it would book", async () => {
    const result = await getMeetingRoomStartTimes({
      duration: "hour:4",
      reservations: [lateMorningReservation],
    });

    expect(
      result.unavailableStartTimes.map(({ startDateTime }) =>
        startDateTime.slice(11)
      )
    ).toEqual(["07:00", "08:00", "09:00", "10:00", "11:00"]);
    expect(result.unavailableStartTimes[0]).toEqual({
      startDateTime: "2099-06-10T07:00",
      startsAt: "2099-06-10T05:00:00Z",
      endsAt: "2099-06-10T09:00:00Z",
    });
  });

  test("lists no taken start on a free day", async () => {
    const result = await getMeetingRoomStartTimes({ duration: "hour:1" });

    expect(result.unavailableStartTimes).toEqual([]);
  });

  test("leaves today's past starts out of both the free and the taken starts", async () => {
    const result = await getMeetingRoomStartTimes({
      duration: "hour:1",
      // 10:37 in Prague.
      now: "2099-06-10T08:37:00Z",
      reservations: [
        lateMorningReservation,
        // 08:00-09:00 in Prague, before now.
        makeReservation({
          tableId: "room-1",
          status: "CONFIRMED",
          startDate: "2099-06-10T06:00:00Z",
          endDate: "2099-06-10T07:00:00Z",
        }),
      ],
    });

    // Starts before 10:00 have passed; 10:00 and 11:00 are taken.
    expect(
      result.unavailableStartTimes.map(({ startDateTime }) =>
        startDateTime.slice(11)
      )
    ).toEqual(["10:00", "11:00"]);
    expect(startHours(result)).toEqual(
      allHoursExcept(
        ...Array.from(
          { length: 12 },
          (_, hour) => `${String(hour).padStart(2, "0")}:00`
        )
      )
    );
  });

  // The meeting-room check reads meeting-room tables only.
  test("lists starts while a cowork table has an invalid seat capacity", async () => {
    const result = await getMeetingRoomStartTimes({
      duration: "hour:1",
      tables: [
        ...meetingRoomTables,
        makeTable({
          id: "invalid-open-space",
          tags: ["cowork:open-space"],
          seats: "not-a-number",
        }),
      ],
    });

    expect(startHours(result)).toEqual(allHoursExcept());
  });

  test("fails on a meeting room without a valid seat capacity", async () => {
    await expect(
      getMeetingRoomStartTimes({
        duration: "hour:1",
        tables: [
          makeTable({
            id: "room-1",
            tags: ["reservation:meeting-room"],
            seats: "not-a-number",
          }),
        ],
      })
    ).rejects.toMatchObject({ _tag: "InvalidDotyposTableSeats" });
  });

  test("ignores reservations that no longer hold the room", async () => {
    const result = await getMeetingRoomStartTimes({
      duration: "hour:1",
      reservations: [
        makeReservation({
          id: "expired-hold",
          tableId: "room-1",
          status: "NEW",
          startDate: "2099-06-10T08:00:00Z",
          endDate: "2099-06-10T10:00:00Z",
        }),
      ],
      expiredHoldDotyposReservationIds: ["expired-hold"],
    });

    expect(startHours(result)).toEqual(allHoursExcept());
  });

  test("keeps the replaced hold's own start free", async () => {
    const result = await getMeetingRoomStartTimes({
      duration: "hour:1",
      reservations: [
        makeReservation({
          id: "replaced-hold",
          tableId: "room-1",
          status: "NEW",
          startDate: "2099-06-10T08:00:00Z",
          endDate: "2099-06-10T09:00:00Z",
        }),
      ],
      excludedDotyposReservationId: "replaced-hold",
    });

    expect(startHours(result)).toContain("10:00");
  });

  const earlySetupByHour = (result: {
    readonly startTimes: ReadonlyArray<{
      readonly startDateTime: string;
      readonly earlySetupAvailable: boolean;
    }>;
  }) =>
    Object.fromEntries(
      result.startTimes.map(({ startDateTime, earlySetupAvailable }) => [
        startDateTime.slice(11),
        earlySetupAvailable,
      ])
    );

  // 09:00-10:00 in Prague.
  const morningReservation = makeReservation({
    tableId: "room-1",
    status: "CONFIRMED",
    startDate: "2099-06-10T07:00:00Z",
    endDate: "2099-06-10T08:00:00Z",
  });

  test("offers setup time only where the room is free 15 minutes before the start", async () => {
    const result = await getMeetingRoomStartTimes({
      duration: "hour:1",
      reservations: [morningReservation],
    });

    expect(earlySetupByHour(result)).toMatchObject({
      "08:00": true,
      "10:00": false,
      "11:00": true,
    });
    expect(startHours(result)).not.toContain("09:00");
  });

  test("checks a midnight start's setup time against the previous evening", async () => {
    // 23:00-23:50 and 23:00-23:45 on the previous Prague day.
    const overlapping = makeReservation({
      tableId: "room-1",
      status: "CONFIRMED",
      startDate: "2099-06-09T21:00:00Z",
      endDate: "2099-06-09T21:50:00Z",
    });
    const endingAtSetupStart = makeReservation({
      tableId: "room-1",
      status: "CONFIRMED",
      startDate: "2099-06-09T21:00:00Z",
      endDate: "2099-06-09T21:45:00Z",
    });

    for (const duration of ["hour:1", "day:1"] as const) {
      const blocked = await getMeetingRoomStartTimes({
        duration,
        reservations: [overlapping],
      });
      const free = await getMeetingRoomStartTimes({
        duration,
        reservations: [endingAtSetupStart],
      });

      expect(earlySetupByHour(blocked)["00:00"]).toBe(false);
      expect(earlySetupByHour(free)["00:00"]).toBe(true);
    }
  });

  test("blocks setup time on a fully occupied previous day", async () => {
    const result = await getMeetingRoomStartTimes({
      duration: "hour:1",
      limitations: [
        WorkspaceCalendarLimitation.FullyOccupied({
          date: "2099-06-09",
          sourceEventId: "calendar-full",
        }),
      ],
    });

    expect(earlySetupByHour(result)).toMatchObject({
      "00:00": false,
      "01:00": true,
    });
  });

  test("needs one room free for both the setup time and the booking", async () => {
    const tables = [
      makeTable({ id: "room-1", tags: ["reservation:meeting-room"] }),
      makeTable({ id: "room-2", tags: ["reservation:meeting-room"] }),
    ];
    // 10:30-11:00 in Prague.
    const secondRoomReservation = makeReservation({
      tableId: "room-2",
      status: "CONFIRMED",
      startDate: "2099-06-10T08:30:00Z",
      endDate: "2099-06-10T09:00:00Z",
    });

    const split = await getMeetingRoomStartTimes({
      duration: "hour:1",
      tables,
      reservations: [morningReservation, secondRoomReservation],
    });
    const secondRoomFree = await getMeetingRoomStartTimes({
      duration: "hour:1",
      tables,
      reservations: [morningReservation],
    });

    expect(earlySetupByHour(split)["10:00"]).toBe(false);
    expect(earlySetupByHour(secondRoomFree)["10:00"]).toBe(true);
  });

  test("frees setup time the replaced hold occupies", async () => {
    const result = await getMeetingRoomStartTimes({
      duration: "hour:1",
      reservations: [
        { ...morningReservation, id: "replaced-hold", status: "NEW" },
      ],
      excludedDotyposReservationId: "replaced-hold",
    });

    expect(earlySetupByHour(result)["10:00"]).toBe(true);
  });

  test("blocks late starts that run into a reservation after midnight", async () => {
    const result = await getMeetingRoomStartTimes({
      duration: "hour:4",
      // 01:00-02:00 in Prague on the next day.
      reservations: [
        makeReservation({
          tableId: "room-1",
          status: "CONFIRMED",
          startDate: "2099-06-10T23:00:00Z",
          endDate: "2099-06-11T00:00:00Z",
        }),
      ],
    });

    expect(startHours(result)).toEqual(allHoursExcept("22:00", "23:00"));
  });

  test("offers no start on a fully occupied Calendar day", async () => {
    const limitations = [
      WorkspaceCalendarLimitation.FullyOccupied({
        date: testDate,
        sourceEventId: "calendar-full",
      }),
    ];

    for (const duration of ["hour:1", "hour:4", "day:1"] as const) {
      const result = await getMeetingRoomStartTimes({ duration, limitations });
      expect(result.startTimes).toEqual([]);
    }
  });

  test("blocks starts that run into a fully occupied next day", async () => {
    const result = await getMeetingRoomStartTimes({
      duration: "hour:4",
      limitations: [
        WorkspaceCalendarLimitation.FullyOccupied({
          date: nextTestDate,
          sourceEventId: "calendar-full",
        }),
      ],
    });

    expect(startHours(result)).toEqual(
      allHoursExcept("21:00", "22:00", "23:00")
    );
  });

  test("keeps partially occupied Calendar days bookable, as the single check does", async () => {
    const result = await getMeetingRoomStartTimes({
      duration: "hour:1",
      limitations: [
        WorkspaceCalendarLimitation.PartiallyOccupied({
          date: testDate,
          startsAt: "14:00",
          endsAt: "17:00",
          sourceEventId: "calendar-partial",
        }),
      ],
    });

    expect(startHours(result)).toEqual(allHoursExcept());
  });

  test("offers the whole day once, only while the room is free all day", async () => {
    const free = await getMeetingRoomStartTimes({ duration: "day:1" });
    const booked = await getMeetingRoomStartTimes({
      duration: "day:1",
      reservations: [lateMorningReservation],
    });

    expect(free.startTimes).toEqual([
      {
        startDateTime: "2099-06-10T00:00",
        startsAt: "2099-06-09T22:00:00Z",
        endsAt: "2099-06-10T22:00:00Z",
        earlySetupAvailable: true,
      },
    ]);
    expect(booked.startTimes).toEqual([]);
  });

  test("starts from the earliest start the form accepts", async () => {
    // 10:37 in Prague.
    const now = "2099-06-10T08:37:00Z";
    const oneHour = await getMeetingRoomStartTimes({
      duration: "hour:1",
      now,
    });
    const fourHours = await getMeetingRoomStartTimes({
      duration: "hour:4",
      now,
    });

    expect(startHours(oneHour)[0]).toBe("10:00");
    expect(startHours(fourHours)[0]).toBe("07:00");
  });

  test("reads no inventory for a day with no start left", async () => {
    const reads: string[] = [];
    const result = await getMeetingRoomStartTimes({
      date: "2099-06-09",
      duration: "hour:1",
      now: "2099-06-10T08:37:00Z",
      onProviderRead: (read) => reads.push(read),
    });

    expect(result.startTimes).toEqual([]);
    expect(reads).toEqual([]);
  });

  test("reads one inventory snapshot covering every date a start on the day or its setup can occupy", async () => {
    for (const duration of ["hour:1", "hour:4", "day:1"] as const) {
      const reads: string[] = [];
      const intervals: DotyposReservationInterval[] = [];
      await getMeetingRoomStartTimes({
        duration,
        onProviderRead: (read) => reads.push(read),
        onReservationInterval: (interval) => intervals.push(interval),
      });

      expect(reads.toSorted()).toEqual([
        "limitations",
        "reservations",
        "tables",
      ]);
      expect(
        intervals.map(({ startDate, endDate }) => [
          startDate.toISOString(),
          endDate.toISOString(),
        ])
      ).toEqual([["2099-06-08T22:00:00.000Z", "2099-06-11T22:00:00.000Z"]]);
    }
  });

  test("adds no provider load after any single check on the date, whatever range it names", async () => {
    const durations = ["hour:1", "hour:4", "day:1"] as const;
    const singleChecks = durations.flatMap((duration) =>
      getMeetingRoomDayStartTimes({
        date: plainDateStringSchema.make(testDate),
        duration: getMeetingRoomReservationDuration(duration),
        now: Temporal.Instant.from(longBefore),
      }).map(({ startDateTime }) => ({ duration, startDateTime }))
    );
    // Late-evening four-hour starts end on the next date.
    expect(singleChecks).toContainEqual({
      duration: "hour:4",
      startDateTime: "2099-06-10T23:00",
    });

    // The form's own query, then direct requests naming broader ranges.
    const requestedRanges = [
      undefined,
      { from: testDate, to: "2099-06-12" },
      { from: "2099-06-01", to: "2099-06-30" },
    ];

    const listLoadsAfterSingleCheck: string[] = [];
    for (const [singleCheck, requestedRange] of singleChecks.flatMap(
      (singleCheck) =>
        requestedRanges.map((range) => [singleCheck, range] as const)
    )) {
      const sharedSnapshots: SharedSnapshots = {
        reservations: new Map(),
        limitations: new Map(),
      };
      const loads: string[] = [];
      const onProviderRead = (read: string) => loads.push(read);

      await checkMeetingRoomStart({
        ...singleCheck,
        ...(requestedRange && { requestedRange }),
        sharedSnapshots,
        onProviderRead,
      });
      expect(loads.toSorted()).toEqual([
        "limitations",
        "reservations",
        "tables",
      ]);

      for (const duration of durations) {
        const loadsBeforeList = loads.length;
        await getMeetingRoomStartTimes({
          duration,
          sharedSnapshots,
          onProviderRead,
        });
        for (const load of loads.slice(loadsBeforeList)) {
          listLoadsAfterSingleCheck.push(
            `${duration} list after ${singleCheck.duration} ${singleCheck.startDateTime} (${requestedRange?.from ?? "form"}..${requestedRange?.to ?? ""}): ${load}`
          );
        }
      }
    }

    expect(listLoadsAfterSingleCheck).toEqual([]);
  });

  test("keeps Prague day boundaries across the autumn daylight-saving change", async () => {
    const autumnChange = "2027-10-31";
    // 23:30-23:59 in Prague, the 25th hour of the day.
    const lateReservation = makeReservation({
      tableId: "room-1",
      status: "CONFIRMED",
      startDate: "2027-10-31T22:30:00Z",
      endDate: "2027-10-31T22:59:00Z",
    });
    const oneHour = await getMeetingRoomStartTimes({
      date: autumnChange,
      duration: "hour:1",
      reservations: [lateReservation],
    });
    const wholeDay = await getMeetingRoomStartTimes({
      date: autumnChange,
      duration: "day:1",
      reservations: [lateReservation],
    });
    const freeWholeDay = await getMeetingRoomStartTimes({
      date: autumnChange,
      duration: "day:1",
    });

    expect(startHours(oneHour)).toEqual(allHoursExcept("02:00", "23:00"));
    expect(wholeDay.startTimes).toEqual([]);
    expect(freeWholeDay.startTimes).toEqual([
      {
        startDateTime: "2027-10-31T00:00",
        startsAt: "2027-10-30T22:00:00Z",
        endsAt: "2027-10-31T23:00:00Z",
        earlySetupAvailable: true,
      },
    ]);
  });

  test("skips the missing hour of the spring daylight-saving change", async () => {
    const result = await getMeetingRoomStartTimes({
      date: "2027-03-28",
      duration: "hour:4",
    });

    expect(startHours(result)).toEqual(allHoursExcept("02:00"));
    expect(result.startTimes.at(-1)).toEqual({
      startDateTime: "2027-03-28T23:00",
      startsAt: "2027-03-28T21:00:00Z",
      endsAt: "2027-03-29T01:00:00Z",
      earlySetupAvailable: true,
    });
  });
});

describe("WorkspaceAvailabilityService meeting-room unavailable dates", () => {
  const meetingRoomTables = [
    makeTable({ id: "room-1", tags: ["reservation:meeting-room"] }),
  ];
  const longBefore = "2026-01-01T00:00:00Z";

  const getMeetingRoomUnavailableDates = (
    input: Parameters<typeof runWithInventory>[1] & {
      readonly from?: string;
      readonly to?: string;
      readonly now?: string;
      readonly excludedDotyposReservationId?: string;
    }
  ) =>
    runWithInventory(
      Effect.gen(function* () {
        const availability = yield* Effect.promise(
          () => import("./workspace-availability.service")
        );
        const service = yield* availability.WorkspaceAvailabilityService;
        yield* TestClock.setTime(
          Temporal.Instant.from(input.now ?? longBefore).epochMilliseconds
        );
        return yield* service.getMeetingRoomUnavailableDates({
          query: { from: input.from ?? testDate, to: input.to ?? nextTestDate },
          ...(input.excludedDotyposReservationId && {
            occupancyExclusion: {
              dotyposReservationId: DotyposReservationIdSchema.make(
                input.excludedDotyposReservationId
              ),
              isPaidNow: Effect.succeed(false),
            },
          }),
        });
      }).pipe(Effect.provide(TestClock.layer())),
      { tables: meetingRoomTables, ...input }
    );

  const unavailableDatesByDuration = (result: {
    readonly durations: ReadonlyArray<{
      readonly duration: string;
      readonly unavailableDates: readonly string[];
    }>;
  }) =>
    Object.fromEntries(
      result.durations.map(({ duration, unavailableDates }) => [
        duration,
        unavailableDates,
      ])
    );

  /** A one-hour booking of the room from `hour` in Prague on the test date. */
  const roomBookedAt = (hour: number, id?: string) =>
    makeReservation({
      ...(id && { id }),
      tableId: "room-1",
      status: "CONFIRMED",
      startDate: Temporal.PlainDate.from(testDate)
        .toZonedDateTime({ timeZone: "Europe/Prague", plainTime: { hour } })
        .toInstant()
        .toString(),
      endDate: Temporal.PlainDate.from(testDate)
        .toZonedDateTime({ timeZone: "Europe/Prague", plainTime: { hour } })
        .add({ hours: 1 })
        .toInstant()
        .toString(),
    });

  test("lists no date on free days, with one entry per purchasable length", async () => {
    const result = await getMeetingRoomUnavailableDates({});

    expect(result).toEqual({
      from: testDate,
      to: nextTestDate,
      unavailableDates: [],
      durations: [
        { duration: "hour:1", unavailableDates: [] },
        { duration: "hour:4", unavailableDates: [] },
        { duration: "day:1", unavailableDates: [] },
      ],
    });
  });

  test("lists a fully occupied Calendar day for every length", async () => {
    const result = await getMeetingRoomUnavailableDates({
      limitations: [
        WorkspaceCalendarLimitation.FullyOccupied({
          date: testDate,
          sourceEventId: "calendar-full",
        }),
      ],
    });

    expect(result.unavailableDates).toEqual([testDate]);
    expect(unavailableDatesByDuration(result)).toEqual({
      "hour:1": [testDate],
      "hour:4": [testDate],
      "day:1": [testDate],
    });
  });

  test("lists a day without a four-hour start for that length only while an hour is still free", async () => {
    // Every four-hour start overlaps one of these; most single hours don't.
    const result = await getMeetingRoomUnavailableDates({
      reservations: [3, 7, 11, 15, 19, 23].map((hour) => roomBookedAt(hour)),
    });

    expect(result.unavailableDates).toEqual([]);
    expect(unavailableDatesByDuration(result)).toEqual({
      "hour:1": [],
      "hour:4": [testDate],
      "day:1": [testDate],
    });
  });

  test("lists a day with no start of any length", async () => {
    const result = await getMeetingRoomUnavailableDates({
      reservations: Array.from({ length: 24 }, (_, hour) => roomBookedAt(hour)),
    });

    expect(result.unavailableDates).toEqual([testDate]);
  });

  test("ignores the replaced hold", async () => {
    const hold = makeReservation({
      id: "replaced-hold",
      tableId: "room-1",
      status: "NEW",
    });
    const excluded = await getMeetingRoomUnavailableDates({
      reservations: [hold],
      excludedDotyposReservationId: "replaced-hold",
    });
    const counted = await getMeetingRoomUnavailableDates({
      reservations: [hold],
    });

    expect(unavailableDatesByDuration(excluded)["day:1"]).toEqual([]);
    expect(unavailableDatesByDuration(counted)["day:1"]).toEqual([testDate]);
  });

  test("lists today once its last start has passed for a length", async () => {
    // 22:30 in Prague: every start left today overlaps the 22:00-24:00 bookings.
    const result = await getMeetingRoomUnavailableDates({
      now: "2099-06-10T20:30:00Z",
      reservations: [roomBookedAt(22), roomBookedAt(23)],
    });

    expect(unavailableDatesByDuration(result)).toEqual({
      "hour:1": [testDate],
      "hour:4": [testDate],
      "day:1": [testDate],
    });
    expect(result.unavailableDates).toEqual([testDate]);
  });

  test("reads one inventory snapshot from the day before the range through its last service date", async () => {
    const reads: string[] = [];
    const intervals: DotyposReservationInterval[] = [];
    await getMeetingRoomUnavailableDates({
      onProviderRead: (read) => reads.push(read),
      onReservationInterval: (interval) => intervals.push(interval),
    });

    expect(reads.toSorted()).toEqual(["limitations", "reservations", "tables"]);
    expect(intervals).toEqual([
      {
        startDate: new Date("2099-06-08T22:00:00Z"),
        endDate: new Date("2099-06-12T22:00:00Z"),
      },
    ]);
  });

  test("accepts the six-month calendar range", async () => {
    const result = await getMeetingRoomUnavailableDates({
      to: "2099-12-10",
    });

    expect(result.to).toBe("2099-12-10");
    expect(result.unavailableDates).toEqual([]);
  });

  test.each([
    ["a range longer than six months", { to: "2099-12-11" }],
    ["a range of thousands of years", { to: "9999-12-31" }],
    ["a range that ends before it starts", { to: "2099-06-09" }],
    ["a date that doesn't exist", { from: "2099-02-30" }],
  ])("refuses %s before reading inventory", async (_case, range) => {
    const reads: string[] = [];

    await expect(
      getMeetingRoomUnavailableDates({
        ...range,
        onProviderRead: (read) => reads.push(read),
      })
    ).rejects.toMatchObject({ _tag: "AvailabilityQueryInvalid" });
    expect(reads).toEqual([]);
  });

  // Each date is unavailable for a length exactly when its start times for
  // that length list no free start, across daylight-saving changes and
  // bookings and closures that reach over midnight.
  test.each([
    ["the spring daylight-saving change", "2027-03-27", "2027-03-29"],
    ["the autumn daylight-saving change", "2099-10-24", "2099-10-26"],
    ["a closure and a booking reaching over midnight", testDate, nextTestDate],
  ])("agrees with the start times on %s", async (_case, from, to) => {
    const input = {
      reservations: [
        // 22:00 on the test date until 03:00 the next day, in Prague.
        makeReservation({
          tableId: "room-1",
          status: "CONFIRMED",
          startDate: "2099-06-10T20:00:00Z",
          endDate: "2099-06-11T01:00:00Z",
        }),
      ],
      limitations: [
        WorkspaceCalendarLimitation.FullyOccupied({
          date: "2099-06-12",
          sourceEventId: "calendar-full",
        }),
      ],
    };
    const result = await getMeetingRoomUnavailableDates({ ...input, from, to });

    const dates = getPlainDatesBetween(
      Temporal.PlainDate.from(from),
      Temporal.PlainDate.from(to)
    ).map((date) => plainDateStringSchema.make(date.toString()));
    for (const { duration, unavailableDates } of result.durations) {
      const startTimes = await Promise.all(
        dates.map((date) =>
          runWithInventory(
            Effect.gen(function* () {
              const availability = yield* Effect.promise(
                () => import("./workspace-availability.service")
              );
              const service = yield* availability.WorkspaceAvailabilityService;
              yield* TestClock.setTime(
                Temporal.Instant.from(longBefore).epochMilliseconds
              );
              return yield* service.getMeetingRoomStartTimes({
                query: {
                  kind: "meeting-room",
                  mode: "start-times",
                  date,
                  duration,
                },
              });
            }).pipe(Effect.provide(TestClock.layer())),
            { tables: meetingRoomTables, ...input }
          )
        )
      );
      expect(unavailableDates).toEqual(
        startTimes
          .filter(({ startTimes: free }) => free.length === 0)
          .map(({ date }) => date)
      );
    }
  });
});

describe("WorkspaceAvailabilityService overnight Reserved Desk stays", () => {
  // testDate 2099-06-10 is in Prague summer time (UTC+2): the overnight stay
  // runs 2099-06-10T10:00Z to 2099-06-11T10:00Z.
  const nextDate = "2099-06-11";
  const tables = [makeTable({ id: "desk-1", tags: ["cowork:reserved-desk"] })];
  const nextDayBooking = makeReservation({
    tableId: "desk-1",
    status: "CONFIRMED",
    startDate: "2099-06-10T22:00:00Z",
    endDate: "2099-06-11T22:00:00Z",
  });
  const morningBooking = makeReservation({
    tableId: "desk-1",
    status: "CONFIRMED",
    startDate: testStart,
    endDate: "2099-06-10T10:00:00Z",
  });
  const nextAfternoonBooking = makeReservation({
    tableId: "desk-1",
    status: "CONFIRMED",
    startDate: "2099-06-11T10:00:00Z",
    endDate: "2099-06-11T22:00:00Z",
  });

  test("closes the arrival date when the desk is taken the next morning", async () => {
    const overnight = await getAvailability({
      date: testDate,
      entryTier: "reserved-desk",
      stay: "overnight",
      tables,
      reservations: [nextDayBooking],
    });
    const day = await getAvailability({
      date: testDate,
      entryTier: "reserved-desk",
      tables,
      reservations: [nextDayBooking],
    });

    expect(overnight.unavailableDates).toEqual([testDate]);
    expect(overnight.unavailableCoworkTiers).toContain("reserved-desk");
    expect(day.unavailableDates).toEqual([]);
    expect(day.unavailableCoworkTiers).not.toContain("reserved-desk");
  });

  test("offers the arrival date when the desk is free from noon", async () => {
    const overnight = await getAvailability({
      date: testDate,
      entryTier: "reserved-desk",
      stay: "overnight",
      tables,
      reservations: [morningBooking, nextAfternoonBooking],
    });

    expect(overnight.unavailableDates).toEqual([]);
    expect(overnight.unavailableCoworkTiers).not.toContain("reserved-desk");
  });

  test("offers a day at a shared table one overnight guest leaves as another arrives", async () => {
    const sharedTable = makeTable({
      id: "shared-1",
      tags: ["cowork:open-space"],
      seats: "2",
    });
    const guest = (startDate: string, endDate: string) =>
      makeReservation({
        tableId: "shared-1",
        status: "CONFIRMED",
        startDate,
        endDate,
      });
    const leaving = guest("2099-06-09T10:00:00Z", "2099-06-10T10:00:00Z");
    const arriving = guest("2099-06-10T10:00:00Z", "2099-06-11T10:00:00Z");
    const getDay = (reservations: readonly Reservation[]) =>
      getAvailability({
        date: testDate,
        entryTier: "open-space",
        tables: [sharedTable],
        reservations,
      });

    expect((await getDay([leaving, arriving])).unavailableDates).toEqual([]);
    expect(
      (
        await getDay([
          leaving,
          arriving,
          guest("2099-06-10T09:00:00Z", "2099-06-10T11:00:00Z"),
        ])
      ).unavailableDates
    ).toEqual([testDate]);
  });

  test("closes the arrival date when the next date is fully occupied", async () => {
    const overnight = await getAvailability({
      date: testDate,
      entryTier: "reserved-desk",
      stay: "overnight",
      tables: coworkOfferTables,
      limitations: [
        WorkspaceCalendarLimitation.FullyOccupied({
          date: nextDate,
          sourceEventId: "calendar-full",
        }),
      ],
    });

    expect(overnight.unavailableDates).toEqual([testDate]);
    expect(overnight.unavailableCoworkTiers).toEqual([
      "open-space",
      "reserved-desk",
    ]);
    expect(overnight.reservedDeskWorkstationRequiredDates).toEqual([]);
  });

  test("reads inventory through the date after the last arrival date", async () => {
    const intervals: DotyposReservationInterval[] = [];
    await getAvailability({
      date: testDate,
      entryTier: "reserved-desk",
      stay: "overnight",
      tables,
      onReservationInterval: (interval) => intervals.push(interval),
    });

    expect(intervals.at(-1)?.endDate.toISOString()).toBe(
      "2099-06-11T22:00:00.000Z"
    );
  });

  test("ensures only the arrival date's noon-to-noon interval", async () => {
    const ensure = (reservations: readonly Reservation[]) =>
      runWithInventory(
        Effect.result(
          Effect.gen(function* () {
            const availability = yield* Effect.promise(
              () => import("./workspace-availability.service")
            );
            const service = yield* availability.WorkspaceAvailabilityService;
            return yield* service.ensureAvailable({
              kind: "cowork",
              date: testDate,
              entryTier: "reserved-desk",
              monitorOption: undefined,
              stay: "overnight",
            });
          })
        ),
        { tables, reservations }
      );

    expect((await ensure([nextDayBooking]))._tag).toBe("Failure");
    expect((await ensure([morningBooking, nextAfternoonBooking]))._tag).toBe(
      "Success"
    );
  });
});
