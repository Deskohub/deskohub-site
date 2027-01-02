import { describe, expect, test } from "bun:test";
import {
  DotyposCustomerIdSchema,
  DotyposReservationSchema,
  DotyposService,
  DotyposTableIdSchema,
  DotyposTableSchema,
  DotyposUnavailable,
} from "@deskohub/dotypos";
import { GoogleCalendarAPIError } from "@deskohub/google-calendar";
import { instantStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Deferred, type Duration, Effect, Fiber, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import {
  CalendarResourceConfig,
  salesCalendarIdSchema,
  workspaceLimitationsCalendarIdSchema,
} from "../../../shared/calendar-resource-config";
import { ReservationWriteInvalidation } from "../../../shared/dotypos-reservation-write-invalidation";
import { TeamTableInventory } from "../../team-table/backend/team-table-inventory";
import { AvailabilityClaims } from "./availability-claims";
import { AdvisoryAvailabilityInventory } from "./availability-inventory";
import {
  GoogleCalendarWorkspaceLimitationsService,
  type IGoogleCalendarWorkspaceLimitationsService,
  WorkspaceCalendarLimitation,
} from "./google-calendar-workspace-limitations.service";
import { toReservationRecord } from "./reservation-record";
import {
  AvailabilityGates,
  WorkspaceAvailabilityLive,
  WorkspaceAvailabilityService,
} from "./workspace-availability.service";

const range = { from: "2027-03-28", to: "2027-03-29" };
const closure = WorkspaceCalendarLimitation.FullyOccupied({
  date: range.from,
  sourceEventId: "closed-for-maintenance",
});

const calendar = (
  id: string,
  listLimitations: IGoogleCalendarWorkspaceLimitationsService["listLimitations"]
) =>
  Layer.merge(
    Layer.succeed(GoogleCalendarWorkspaceLimitationsService, {
      listLimitations,
    }),
    Layer.succeed(CalendarResourceConfig, {
      workspaceLimitationsCalendarId:
        workspaceLimitationsCalendarIdSchema.make(id),
      salesCalendarId: salesCalendarIdSchema.make("sales"),
    })
  );

/** Rebuild the inventory for each request, like the API. */
const read = (
  id: string,
  load: IGoogleCalendarWorkspaceLimitationsService["listLimitations"],
  query = range
) =>
  Effect.flatMap(AdvisoryAvailabilityInventory, (inventory) =>
    inventory.listLimitations(query)
  ).pipe(
    Effect.provide(
      AdvisoryAvailabilityInventory.Browsing.pipe(
        Layer.provide(
          Layer.merge(
            calendar(id, load),
            Layer.mock(DotyposService, { getTables: () => Effect.succeed([]) })
          )
        )
      )
    )
  );

describe("calendar closures while browsing", () => {
  test("a cached opening never authorizes a booking when the same dates have just closed", async () => {
    const table = Schema.decodeSync(DotyposTableSchema)({
      id: "shared-table",
      _cloudId: "cloud",
      display: true,
      enabled: true,
      name: "Team Table",
      seats: "4",
      tags: ["cowork:open-space", "reservation:table"],
    });
    const calendarReads: (typeof range)[] = [];
    let reservations = 0;
    let tables = 0;
    let claims = 0;
    let closed = false;
    const providers = Layer.merge(
      calendar("booking", (query) =>
        Effect.sync(() => {
          calendarReads.push(query);
          return closed ? [closure] : [];
        })
      ),
      Layer.mock(DotyposService, {
        getTables: () =>
          Effect.sync(() => {
            tables++;
            return [table];
          }),
        listActiveReservationsOverlapping: () =>
          Effect.sync(() => {
            reservations++;
            return [];
          }),
      })
    );
    const availability = WorkspaceAvailabilityLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          AdvisoryAvailabilityInventory.Browsing,
          Layer.succeed(AvailabilityGates, {
            coworkPasses: Effect.succeed(false),
            teamTable: Effect.succeed(true),
          }),
          Layer.succeed(TeamTableInventory, () => Effect.succeed([])),
          Layer.mock(AvailabilityClaims, {
            selectPendingPassDayCapacity: () => Effect.succeed([]),
            selectExpiredHoldDotyposReservationIds: () => Effect.succeed([]),
            selectTeamTableDotyposReservationIds: () => Effect.succeed([]),
            selectLocalTableCapacity: () =>
              Effect.sync(() => {
                claims++;
                return [];
              }),
          })
        )
      ),
      Layer.provide(providers)
    );
    const reservation = {
      kind: "table",
      seats: 4,
      // The same two Prague dates as the single-day calendar plus its overnight spill.
      startsAt: instantStringSchema.make("2027-03-28T21:00:00Z"),
      endsAt: instantStringSchema.make("2027-03-28T23:00:00Z"),
    } as const;
    const browse = Effect.flatMap(WorkspaceAvailabilityService, (service) =>
      service.getAvailability({
        query: { kind: "table", from: range.from, to: range.from, seats: 4 },
      })
    ).pipe(Effect.provide(availability));
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2027-03-22T13:00:00Z"));
        expect((yield* browse).unavailableDates).toEqual([]);
        closed = true;
        expect((yield* browse).unavailableDates).toEqual([]);
        expect(calendarReads).toEqual([range]);
        expect({ tables, reservations, claims }).toEqual({
          tables: 1,
          reservations: 1,
          claims: 2,
        });
        const service = yield* WorkspaceAvailabilityService.pipe(
          Effect.provide(availability)
        );
        expect(
          yield* service.getLiveTeamTablePlan(reservation)
        ).toBeUndefined();
        expect(
          (yield* Effect.flip(service.ensureAvailable(reservation)))._tag
        ).toBe("WorkspaceTableUnavailableError");
        expect(calendarReads).toEqual([range, range, range]);
        // Both booking checks read Dotypos themselves.
        expect({ tables, reservations }).toEqual({
          tables: 3,
          reservations: 3,
        });
        yield* TestClock.adjust("30 seconds");
        expect((yield* browse).unavailableDates).toEqual([range.from]);
        expect(calendarReads).toEqual([range, range, range, range]);
      }).pipe(Effect.provide(TestClock.layer()))
    );
  });

  test("shares successful reads across requests for 30 seconds without extending freshness on hits", async () => {
    let reads = 0;
    await Effect.runPromise(
      Effect.gen(function* () {
        const request = read("expiry", () =>
          Effect.gen(function* () {
            if (++reads !== 1) return [closure];
            yield* Effect.sleep("10 seconds");
            return [];
          })
        );
        const first = yield* Effect.forkChild(request);
        yield* TestClock.adjust("10 seconds");
        expect(yield* Fiber.join(first)).toEqual([]);
        // The slow read already used ten of its thirty seconds.
        yield* TestClock.adjust("19999 millis");
        expect(yield* request).toEqual([]);
        yield* TestClock.adjust("1 millis");
        expect(yield* request).toEqual([closure]);
        expect(yield* request).toEqual([closure]);
        expect(reads).toBe(2);
      }).pipe(Effect.provide(TestClock.layer()))
    );
  });

  test("a request that joins a lookup already 30 seconds old reads again", async () => {
    let reads = 0;
    await Effect.runPromise(
      Effect.gen(function* () {
        const request = read("slow-join", () =>
          Effect.gen(function* () {
            if (++reads !== 1) return [closure];
            yield* Effect.sleep("40 seconds");
            return [];
          })
        );
        const first = yield* Effect.forkChild(request);
        yield* TestClock.adjust("29 seconds");
        const recent = yield* Effect.forkChild(request);
        yield* TestClock.adjust("1 second");
        const late = yield* Effect.forkChild(request);
        yield* TestClock.adjust("10 seconds");
        expect(yield* Fiber.join(first)).toEqual([]);
        expect(yield* Fiber.join(recent)).toEqual([]);
        expect(yield* Fiber.join(late)).toEqual([closure]);
        expect(reads).toBe(2);
      }).pipe(Effect.provide(TestClock.layer()))
    );
  });

  test("evicts only completed snapshots while a slower date lookup is shared", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let slowReads = 0;
        let otherReads = 0;
        const slow = read("capacity", () =>
          Effect.gen(function* () {
            if (++slowReads !== 1) return [closure];
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(release);
            return [];
          })
        );
        const other = (days: number) => {
          const date = Temporal.PlainDate.from(range.to)
            .add({ days })
            .toString();
          return read(
            "capacity",
            () =>
              Effect.sync(() => {
                otherReads++;
                return [];
              }),
            { from: date, to: date }
          );
        };
        const first = yield* Effect.forkChild(slow);
        yield* Deferred.await(started);
        // Let the first lookup suspend before filling the cache.
        yield* TestClock.adjust("1 millis");
        for (let days = 0; days < 128; days++) yield* other(days);
        const second = yield* Effect.forkChild(slow);
        yield* TestClock.adjust("1 millis");
        yield* Deferred.succeed(release, undefined);
        expect(yield* Fiber.join(first)).toEqual([]);
        expect(yield* Fiber.join(second)).toEqual([]);
        expect(yield* slow).toEqual([]);
        expect(slowReads).toBe(1);
        yield* other(127);
        expect(otherReads).toBe(128);
        yield* other(0);
        expect(otherReads).toBe(129);
      }).pipe(Effect.provide(TestClock.layer()))
    );
  });

  test("separates calendars and both date bounds and uses the current provider on a miss", async () => {
    const calls: string[] = [];
    const request = (id: string, query = range) =>
      read(
        id,
        ({ from, to }) =>
          Effect.sync(() => {
            calls.push(id);
            return from === range.from && to === range.to && id === "closed"
              ? [closure]
              : [];
          }),
        query
      );
    expect(await Effect.runPromise(request("closed"))).toEqual([closure]);
    expect(await Effect.runPromise(request("open"))).toEqual([]);
    expect(
      await Effect.runPromise(request("closed", { ...range, from: range.to }))
    ).toEqual([]);
    expect(
      await Effect.runPromise(request("closed", { ...range, to: "2027-03-30" }))
    ).toEqual([]);
    expect(await Effect.runPromise(request("closed", { ...range }))).toEqual([
      closure,
    ]);
    expect(calls).toEqual(["closed", "open", "closed", "closed"]);
  });

  test("neither caches a failure nor falls back to expired closures", async () => {
    const failure = new GoogleCalendarAPIError({ operation: "events.list" });
    await Effect.runPromise(
      Effect.gen(function* () {
        expect(
          yield* read("recovery", () => Effect.succeed([closure]))
        ).toEqual([closure]);
        yield* TestClock.adjust("30 seconds");
        expect(
          yield* Effect.flip(read("recovery", () => Effect.fail(failure)))
        ).toBe(failure);
        expect(yield* read("recovery", () => Effect.succeed([]))).toEqual([]);
      }).pipe(Effect.provide(TestClock.layer()))
    );
  });

  test("keeps a shared lookup alive until the last waiter cancels", async () => {
    let calls = 0;
    await Effect.runPromise(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const request = read("concurrent", () =>
          Effect.gen(function* () {
            calls++;
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(release);
            return [closure];
          })
        );
        const first = yield* Effect.forkChild(request);
        yield* Deferred.await(started);
        const second = yield* Effect.forkChild(request);
        yield* TestClock.adjust("1 millis");
        yield* Fiber.interrupt(first);
        yield* Deferred.succeed(release, undefined);
        expect(yield* Fiber.join(second)).toEqual([closure]);
        expect(calls).toBe(1);
      }).pipe(Effect.provide(TestClock.layer()))
    );
  });

  test("concurrent waiters see the same failure and the next request retries", async () => {
    const failure = new GoogleCalendarAPIError({ operation: "events.list" });
    let calls = 0;
    await Effect.runPromise(
      Effect.gen(function* () {
        const request = read("shared-failure", () =>
          Effect.gen(function* () {
            if (++calls === 1) {
              yield* Effect.sleep("1 second");
              return yield* Effect.fail(failure);
            }
            return [closure];
          })
        );
        const pending = yield* Effect.all(
          [Effect.flip(request), Effect.flip(request)],
          { concurrency: "unbounded" }
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust("1 second");
        expect(yield* Fiber.join(pending)).toEqual([failure, failure]);
        expect(calls).toBe(1);
        expect(yield* request).toEqual([closure]);
        expect(calls).toBe(2);
      }).pipe(Effect.provide(TestClock.layer()))
    );
  });

  test("retries after an abandoned read", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const pending = yield* read("cancelled", () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never)
          )
        ).pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* Fiber.interrupt(pending);
        expect(
          yield* read("cancelled", () => Effect.succeed([closure]))
        ).toEqual([closure]);
      })
    );
  });
});

describe("Dotypos reads while browsing", () => {
  const table = Schema.decodeSync(DotyposTableSchema)({
    id: "desk",
    _cloudId: "cloud",
    name: "Desk",
    seats: "1",
  });
  const booking = Schema.decodeSync(DotyposReservationSchema)({
    id: "1",
    _branchId: "branch",
    _cloudId: "cloud",
    _customerId: "7",
    _tableId: "desk",
    startDate: "2027-03-28T08:00:00Z",
    endDate: "2027-03-28T16:00:00Z",
    note: "Private note",
    seats: "1",
    status: "NEW",
  });
  const day = {
    startDate: new Date("2027-03-27T23:00:00Z"),
    endDate: new Date("2027-03-28T22:00:00Z"),
  };

  /** One venue whose Dotypos reads are counted, and whose bookings change. */
  const makeVenue = (id: string, replyDelay: Duration.Input = 0) => {
    const reads = { tables: 0, reservations: 0 };
    const bookings = [booking];
    // The reply is lost after Dotypos applied the write.
    const lostReply = (
      operation: "confirmReservation" | "setReservationStatusIfMatches"
    ) =>
      Effect.suspend(() => {
        bookings.splice(0, 1, { ...booking, status: "CONFIRMED" });
        return Effect.fail(
          new DotyposUnavailable({ operation, reason: "timeout" })
        );
      });
    const dotypos = ReservationWriteInvalidation.pipe(
      Layer.provide(
        Layer.mock(DotyposService, {
          getTables: () =>
            Effect.sync(() => {
              reads.tables++;
              return [table];
            }),
          listActiveReservationsOverlapping: () =>
            Effect.sync(() => {
              reads.reservations++;
              return [...bookings];
            }).pipe(Effect.tap(Effect.sleep(replyDelay))),
          confirmReservation: () => lostReply("confirmReservation"),
          setReservationStatusIfMatches: () =>
            lostReply("setReservationStatusIfMatches"),
          // The reply is lost after Dotypos applied the cancellation.
          cancelReservation: () =>
            Effect.suspend(() => {
              bookings.length = 0;
              return Effect.fail(
                new DotyposUnavailable({
                  operation: "cancelReservation",
                  reason: "timeout",
                })
              );
            }),
        })
      )
    );
    const providers = Layer.merge(
      calendar(id, () => Effect.succeed([])),
      dotypos
    );
    /** Rebuild the inventory for each request, like the API. */
    const request = <A, E>(
      use: (
        inventory: AdvisoryAvailabilityInventory["Service"]
      ) => Effect.Effect<A, E>
    ) =>
      Effect.flatMap(AdvisoryAvailabilityInventory, use).pipe(
        Effect.provide(
          AdvisoryAvailabilityInventory.Browsing.pipe(Layer.provide(providers))
        )
      );
    return {
      reads,
      tables: request((inventory) => inventory.tables),
      reservations: (interval = day) =>
        request((inventory) =>
          inventory.listActiveReservationsOverlapping(interval)
        ),
      write: <A, E>(
        send: (service: DotyposService["Service"]) => Effect.Effect<A, E>
      ) =>
        Effect.flatMap(DotyposService, send).pipe(
          Effect.provide(dotypos),
          Effect.ignore
        ),
    };
  };

  test("shares tables for five minutes and each interval's bookings for 30 seconds", async () => {
    const venue = makeVenue("dotypos-expiry");
    await Effect.runPromise(
      Effect.gen(function* () {
        const browse = Effect.all([venue.tables, venue.reservations()]);
        yield* browse;
        yield* TestClock.adjust("29999 millis");
        yield* browse;
        expect(venue.reads).toEqual({ tables: 1, reservations: 1 });
        yield* TestClock.adjust("1 millis");
        yield* browse;
        expect(venue.reads).toEqual({ tables: 1, reservations: 2 });
        yield* venue.reservations({ ...day, startDate: new Date(0) });
        expect(venue.reads.reservations).toBe(3);
        yield* TestClock.adjust("270 seconds");
        yield* venue.tables;
        expect(venue.reads.tables).toBe(2);
      }).pipe(Effect.provide(TestClock.layer()))
    );
  });

  test("a cancellation from this process frees the desk at once, even when its reply is lost", async () => {
    const venue = makeVenue("dotypos-write");
    await Effect.runPromise(
      Effect.gen(function* () {
        expect(yield* venue.reservations()).toHaveLength(1);
        yield* venue.write((service) => service.cancelReservation(booking.id));
        expect(yield* venue.reservations()).toEqual([]);
        expect(venue.reads.reservations).toBe(2);
      })
    );
  });

  test.each([
    {
      name: "a confirmation",
      confirm: (service: DotyposService["Service"]) =>
        service.confirmReservation(booking.id),
    },
    {
      name: "a conditional confirmation",
      confirm: (service: DotyposService["Service"]) =>
        service.setReservationStatusIfMatches({
          reservationId: booking.id,
          status: "CONFIRMED",
          expectedNoteLine: "Private note",
          expectedBooking: {
            customerId: DotyposCustomerIdSchema.make("7"),
            tableId: DotyposTableIdSchema.make("desk"),
            seats: 1,
            startDate: new Date(booking.startDate),
            endDate: new Date(booking.endDate),
          },
        }),
    },
  ])(
    "$name from this process shows at once, even when its reply is lost",
    async ({ name, confirm }) => {
      const venue = makeVenue(`dotypos-${name}`);
      await Effect.runPromise(
        Effect.gen(function* () {
          expect(yield* venue.reservations()).toMatchObject([
            { status: "NEW" },
          ]);
          yield* venue.write(confirm);
          expect(yield* venue.reservations()).toMatchObject([
            { status: "CONFIRMED" },
          ]);
        })
      );
    }
  );

  test("a read still pending during a cancellation never answers later requests", async () => {
    const venue = makeVenue("dotypos-pending-write", "5 seconds");
    await Effect.runPromise(
      Effect.gen(function* () {
        const before = yield* Effect.forkChild(venue.reservations());
        yield* TestClock.adjust("1 second");
        yield* venue.write((service) => service.cancelReservation(booking.id));
        const during = yield* Effect.forkChild(venue.reservations());
        yield* TestClock.adjust("5 seconds");
        expect(yield* Fiber.join(before)).toHaveLength(1);
        expect(yield* Fiber.join(during)).toEqual([]);
        expect(yield* venue.reservations()).toEqual([]);
        expect(venue.reads.reservations).toBe(2);
      }).pipe(Effect.provide(TestClock.layer()))
    );
  });

  test("keeps customer links and notes out of shared bookings", async () => {
    const [shared] = await Effect.runPromise(
      makeVenue("dotypos-privacy").reservations()
    );
    expect(shared).toEqual(toReservationRecord(booking));
    expect(shared).not.toHaveProperty("note");
    expect(shared).not.toHaveProperty("_customerId");
  });

  test("never serves one venue's tables or bookings to another", async () => {
    const [first, second] = [makeVenue("venue-a"), makeVenue("venue-b")];
    await Effect.runPromise(
      Effect.all([
        first.tables,
        first.reservations(),
        second.tables,
        second.reservations(),
      ])
    );
    expect(second.reads).toEqual({ tables: 1, reservations: 1 });
  });
});
