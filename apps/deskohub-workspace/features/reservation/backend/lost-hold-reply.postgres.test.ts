import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";

import { afterEach, describe, expect, test } from "bun:test";
import {
  type CreateDotyposReservationInput,
  type DotyposReservation,
  DotyposService,
  DotyposTableIdSchema,
  DotyposUnavailable,
  DotyposUncertain,
  type IDotyposService,
} from "@deskohub/dotypos";
import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import { testEmailAddress } from "@deskohub/test-email";
import { reservationOrderIssuanceSchema } from "@deskohub/workspace-domain/features/reservation/reservation-order";
import { asc, eq, inArray } from "drizzle-orm";
import { Deferred, Effect, Fiber, Layer, Schema } from "effect";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import { workspaceReservations } from "@/db/schema";
import { customerAgentClientIdSchema } from "@/features/account/backend/auth/customer-agent-authorization.service";
import type { CustomerAccountId } from "@/features/account/customer-account";
import { recordCheckoutAnalytics } from "@/features/checkout/backend/analytics/checkout-analytics.service.mock";
import {
  processReservationHoldCleanupScheduleMessage,
  ReservationHoldCleanupScheduleService,
  ReservationHoldCleanupService,
  UnpaidHoldRelease,
} from "@/features/checkout/backend/holds";
import { ProviderPaymentFinalizationService } from "@/features/checkout/backend/payment/provider-payment-finalization.service";
import { PaymentLifecycleRepository } from "@/features/checkout/backend/repositories/payment-lifecycle.repository";
import { WorkspaceTableAssignmentServiceMock } from "@/features/checkout/backend/reservation/workspace-table-assignment.service.mock";
import {
  checkoutAttemptIdSchema,
  checkoutSessionIdSchema,
} from "@/features/checkout/checkout-identifiers";
import { checkoutDetailsSchema } from "@/features/checkout/schemas/checkout-details";
import { requireValue } from "@/shared/testing/require-value.test-utils";
import { TestSealedStateKeys } from "@/shared/testing/sealed-state-keys.test-utils";
import {
  syntheticDotyposCustomerId,
  workspaceFixtures,
} from "@/shared/testing/workspace-fixtures.test-utils";
import {
  connectWorkspacePostgresTestDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { agentSelectionKeySchema, type BookingAgent } from "./booking-agent";
import { ReservationHolds } from "./reservation-holds.service";
import { WorkspaceAvailabilityService } from "./workspace-availability.service";
import { WorkspaceReservationRepository } from "./workspace-reservation.repository";

const postgresDatabase = await connectWorkspacePostgresTestDatabase();

type HoldRequest = Parameters<
  (typeof ReservationHolds)["Service"]["holdForAttempt"]
>[0];

const reservation = Schema.decodeUnknownSync(
  reservationOrderIssuanceSchema("CZ")
)({
  kind: "cowork",
  entryTier: "open-space",
  date: "2099-06-10",
  coffee: false,
  name: "Ada Lovelace",
  email: testEmailAddress("ada"),
  phone: "+420 777 777 777",
  billing: { purpose: "personal", invoice: "none" },
});
const reservationWithCoffee = Schema.decodeUnknownSync(
  reservationOrderIssuanceSchema("CZ")
)({ ...reservation, coffee: true });

const checkoutDetails = Schema.decodeUnknownSync(checkoutDetailsSchema)({
  locale: "en-US",
  reservation: {
    kind: "cowork",
    entryTier: "open-space",
    date: "2099-06-10",
    coffee: false,
  },
  payment: {
    expectedPrice: { value: 29_000, exponent: 2, currency: "CZK" },
    undiscountedPrice: { value: 29_000, exponent: 2, currency: "CZK" },
    discounts: [],
    summary: {
      sections: [],
      total: { value: 29_000, exponent: 2, currency: "CZK" },
    },
  },
  legal: {},
});

const lostReply = new DotyposUncertain({
  operation: "createReservation",
  request: "reservation.create",
  reason: "timeout",
});

describe.skipIf(!postgresDatabase)(
  "a booking Dotypos made whose reply was lost, on Postgres",
  () => {
    const postgres = requireTestDatabase(postgresDatabase);
    const authors: CustomerAccountId[] = [];

    afterEach(async () => {
      if (authors.length === 0) return;
      await postgres.db
        .delete(workspaceReservations)
        .where(inArray(workspaceReservations.authorAccountId, authors))
        .pipe(Effect.runPromise);
      authors.length = 0;
    });

    // The nightly sweep reads the whole table, which other suites share: it
    // sees every due row here, and acts on this suite's.
    const ownReservations = Layer.effect(
      WorkspaceReservationRepository,
      Effect.map(WorkspaceReservationRepository, (repository) => {
        const ofThisSuite =
          (select: typeof repository.selectExpiredHolds) =>
          (input: Parameters<typeof select>[0]) =>
            select({ ...input, limit: 10_000 }).pipe(
              Effect.map((rows) =>
                rows
                  .filter(({ authorAccountId }) =>
                    authors.some((author) => author === authorAccountId)
                  )
                  .slice(0, input.limit)
              )
            );
        return {
          ...repository,
          selectExpiredHolds: ofThisSuite(repository.selectExpiredHolds),
          selectOverdueHoldCreations: ofThisSuite(
            repository.selectOverdueHoldCreations
          ),
        };
      })
    ).pipe(
      Layer.provide(
        WorkspaceReservationRepository.Default.pipe(
          Layer.provide(postgres.layer)
        )
      )
    );

    /**
     * Holds and hold cleanup over Postgres and one stateful Dotypos. Each
     * entry of `replies` decides one create: `lost` makes the booking and
     * loses the reply, `late` loses the reply and makes the booking only on
     * `landLateBooking`. Later creates answer normally.
     */
    const makeWorld = (
      replies: ("lost" | "late" | "answered")[] = [],
      overrides: (
        service: IDotyposService
      ) => Partial<IDotyposService> = () => ({})
    ) => {
      const requests: string[] = [];
      const dotypos = makeInMemoryDotypos(
        {},
        {
          onRequest: ({ operation }) =>
            Effect.sync(() => void requests.push(operation)),
        }
      );
      const late: CreateDotyposReservationInput[] = [];
      const provider = Layer.succeed(DotyposService, {
        ...dotypos.service,
        createReservation: (input: CreateDotyposReservationInput) => {
          const reply = replies.shift() ?? "answered";
          if (reply === "late") {
            late.push(input);
            return Effect.fail(lostReply);
          }
          const created = dotypos.service.createReservation(input);
          return reply === "lost"
            ? created.pipe(Effect.andThen(Effect.fail(lostReply)))
            : created;
        },
        ...overrides(dotypos.service),
      });
      const enqueued: { orderId: string; expiresAt: number }[] = [];
      const shared = Layer.mergeAll(
        WorkspaceDatabaseAdvisoryLock.makeLayer(postgres.databasePool),
        ownReservations,
        provider,
        recordCheckoutAnalytics().layer
      );
      const holds = ReservationHolds.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            shared,
            Layer.mock(WorkspaceAvailabilityService, {
              ensureAvailable: () => Effect.void,
            }),
            WorkspaceTableAssignmentServiceMock({
              assignTableId: () =>
                Effect.succeed(DotyposTableIdSchema.make("table-id")),
            }),
            Layer.mock(ReservationHoldCleanupScheduleService, {
              enqueueCleanup: (input) =>
                Effect.sync(
                  () =>
                    void enqueued.push({
                      orderId: input.orderId,
                      expiresAt:
                        input.reservationHoldExpiresAt.epochMilliseconds,
                    })
                ),
            }),
            TestSealedStateKeys
          )
        )
      );
      const cleanup = ReservationHoldCleanupService.Default.pipe(
        Layer.provide(UnpaidHoldRelease.Default),
        Layer.provide(
          Layer.mergeAll(
            shared,
            Layer.mock(PaymentLifecycleRepository, {}),
            Layer.mock(ProviderPaymentFinalizationService, {})
          )
        )
      );
      const hold = (request: HoldRequest) =>
        ReservationHolds.pipe(
          Effect.flatMap((service) => service.holdForAttempt(request)),
          Effect.provide(holds)
        );
      const cleanUp = (row: Row, checkedAt = after(row, { minutes: 1 })) =>
        ReservationHoldCleanupService.pipe(
          Effect.flatMap((service) =>
            service.cancelOrderHold({
              orderId: row.id,
              holdExpiresAt: requireValue(row.reservationHoldExpiresAt),
              checkedAt,
            })
          ),
          Effect.provide(cleanup)
        );
      return {
        requests,
        enqueued,
        dotypos,
        hold,
        cleanUp,
        deliver: (row: Row, checkedAt: Temporal.Instant) =>
          processReservationHoldCleanupScheduleMessage(
            {
              orderId: row.id,
              reservationHoldExpiresAtIso: requireValue(
                row.reservationHoldExpiresAt
              ).toString(),
            },
            checkedAt
          ).pipe(Effect.provide(cleanup)),
        sweep: (now: Temporal.Instant) =>
          ReservationHoldCleanupService.pipe(
            Effect.flatMap((service) =>
              service.sweepExpiredHolds({ now, limit: 25 })
            ),
            Effect.provide(cleanup),
            Effect.runPromise
          ),
        landLateBooking: () =>
          Effect.forEach(
            late.splice(0),
            dotypos.service.createReservation
          ).pipe(Effect.runPromise),
        /** The bookings that still take a table. */
        active: () =>
          [...dotypos.reservations.values()].filter(
            ({ status }) => status !== "CANCELLED"
          ),
        /** A change staff make in Dotypos. */
        staffEdit: (change: Partial<DotyposReservation>) => {
          const booking = requireValue([...dotypos.reservations.values()][0]);
          dotypos.reservations.set(booking.id, {
            ...booking,
            ...change,
            versionDate: "2099-01-01T00:00:00.000000Z",
          });
        },
      };
    };

    type Row = typeof workspaceReservations.$inferSelect;
    const after = (row: Row, duration: Temporal.DurationLike) =>
      requireValue(row.reservationHoldExpiresAt).add(duration);

    const rowsOf = (author: CustomerAccountId) =>
      postgres.db
        .select()
        .from(workspaceReservations)
        .where(eq(workspaceReservations.authorAccountId, author))
        .orderBy(asc(workspaceReservations.createdAt))
        .pipe(Effect.runPromise);
    const onlyRowOf = async (author: CustomerAccountId) => {
      const rows = await rowsOf(author);
      expect(rows).toHaveLength(1);
      return requireValue(rows[0]);
    };

    const newRequest = async (
      agent?: BookingAgent["Service"]
    ): Promise<HoldRequest> => {
      const author = await workspaceFixtures(postgres.db)
        .customerAccount()
        .pipe(Effect.runPromise);
      authors.push(author);
      return {
        checkout: {
          sessionId: checkoutSessionIdSchema.make(
            `session-${crypto.randomUUID()}`
          ),
          attemptId: checkoutAttemptIdSchema.make(
            `attempt-${crypto.randomUUID()}`
          ),
        },
        reservation,
        booking: {
          author,
          customer: syntheticDotyposCustomerId(),
          locale: "en-US",
          purpose: "personal",
          bookedAt: Temporal.Now.instant(),
          ...(agent && { agent }),
        },
        checkoutDetails,
      };
    };

    /** Loses the reply to a request's create, and returns what was stored. */
    const loseReply = async (
      world: ReturnType<typeof makeWorld>,
      request: HoldRequest
    ) => {
      expect(
        await world.hold(request).pipe(Effect.flip, Effect.runPromise)
      ).toBe(lostReply);
      return onlyRowOf(request.booking.author);
    };

    describe("when the customer tries again", () => {
      test("adopts the booking instead of making another", async () => {
        const world = makeWorld(["lost"]);
        const request = await newRequest();
        const lost = await loseReply(world, request);
        const [booking] = world.active();

        const retried = await world.hold(request).pipe(Effect.runPromise);

        expect(retried).toMatchObject({
          kind: "reused",
          reservation: { id: lost.id },
        });
        expect(world.active()).toEqual([requireValue(booking)]);
        expect(await onlyRowOf(request.booking.author)).toMatchObject({
          reservationState: "held",
          dotyposReservationId: booking?.id,
          failureCode: null,
        });
        // Adopting costs one lookup, and no second create.
        expect(world.requests).toEqual([
          "createReservation",
          "listReservations",
        ]);
      });

      test("adopts it once when two tries run at the same time", async () => {
        const world = makeWorld(["lost"]);
        const request = await newRequest();
        await loseReply(world, request);

        const tries = await Effect.all(
          [world.hold(request), world.hold(request)],
          { concurrency: "unbounded" }
        ).pipe(Effect.runPromise);

        expect(tries.map(({ kind }) => kind)).toEqual(["reused", "reused"]);
        expect(world.active()).toHaveLength(1);
        await onlyRowOf(request.booking.author);
      });

      test("a try that waits for the losing one adopts its booking", async () => {
        const posting = await Effect.runPromise(Deferred.make<void>());
        const release = await Effect.runPromise(Deferred.make<void>());
        const world = makeWorld([], (service) => ({
          createReservation: (input) =>
            service
              .createReservation(input)
              .pipe(
                Effect.andThen(Deferred.succeed(posting, undefined)),
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(Effect.fail(lostReply))
              ),
        }));
        const request = await newRequest();

        const outcome = await Effect.gen(function* () {
          const losing = yield* Effect.forkChild(
            world.hold(request).pipe(Effect.flip)
          );
          yield* Deferred.await(posting);
          const waiting = yield* Effect.forkChild(world.hold(request));
          yield* Effect.sleep("300 millis");
          yield* Deferred.succeed(release, undefined);
          expect(yield* Fiber.join(losing)).toBe(lostReply);
          return yield* Fiber.join(waiting);
        }).pipe(Effect.runPromise);

        expect(outcome.kind).toBe("reused");
        expect(world.active()).toHaveLength(1);
      });

      test("cancels it when the customer now books something else", async () => {
        const world = makeWorld(["lost"]);
        const request = await newRequest();
        const lost = await loseReply(world, request);
        const [ghost] = world.active();

        const next = await world
          .hold({
            ...request,
            checkout: {
              ...request.checkout,
              attemptId: checkoutAttemptIdSchema.make(
                `attempt-${crypto.randomUUID()}`
              ),
            },
            reservation: reservationWithCoffee,
          })
          .pipe(Effect.runPromise);

        expect(next.kind).toBe("created");
        expect(world.active().map(({ id }) => id)).not.toContain(
          requireValue(ghost).id
        );
        expect(world.active()).toHaveLength(1);
        const rows = await rowsOf(request.booking.author);
        expect(rows.find(({ id }) => id === lost.id)?.reservationState).toBe(
          "cancelled"
        );
      });

      test("a booking that lands after an empty lookup is cancelled, and the retried one stays", async () => {
        const world = makeWorld(["late"]);
        const request = await newRequest();
        const lost = await loseReply(world, request);

        const retried = await world.hold(request).pipe(Effect.runPromise);
        if (retried.kind !== "created") throw new Error("Expected a new hold");
        expect(retried.reservationId).not.toBe(lost.id);
        const [kept] = world.active();
        const [ghost] = await world.landLateBooking();
        expect(world.active()).toHaveLength(2);

        expect(await world.cleanUp(lost).pipe(Effect.runPromise)).toBe(
          "cancelled"
        );

        expect(world.active()).toEqual([requireValue(kept)]);
        expect(
          world.dotypos.reservations.get(requireValue(ghost).id)?.status
        ).toBe("CANCELLED");
      });

      test.each([
        ["confirmed", { status: "CONFIRMED" }],
        ["moved", { _tableId: DotyposTableIdSchema.make("another-table") }],
      ] as const)(
        "leaves a booking staff %s and holds anew",
        async (_, change) => {
          const world = makeWorld(["lost"]);
          const request = await newRequest();
          const lost = await loseReply(world, request);
          world.staffEdit(change);

          const retried = await world.hold(request).pipe(Effect.runPromise);

          if (retried.kind !== "created")
            throw new Error("Expected a new hold");
          expect(retried.reservationId).not.toBe(lost.id);
          expect(world.active()).toHaveLength(2);
        }
      );

      test.each([
        ["adopts the booking", "lost", "reused"],
        ["holds anew when there is no booking", "late", "created"],
      ] as const)("an agent's repeat %s", async (_, reply, kind) => {
        const world = makeWorld([reply]);
        const request = await newRequest({
          clientId: customerAgentClientIdSchema.make(
            "https://agent.example/client"
          ),
          selectionKey: agentSelectionKeySchema.make(
            `selection-${crypto.randomUUID()}`
          ),
        });
        await loseReply(world, request);

        const repeat = await world.hold(request).pipe(Effect.runPromise);
        const again = await world.hold(request).pipe(Effect.runPromise);

        expect(repeat.kind).toBe(kind);
        expect(again.kind).toBe("reused");
        expect(world.active()).toHaveLength(1);
      });
    });

    describe("when the customer leaves", () => {
      test("cleanup cancels the booking at the hold's deadline", async () => {
        const world = makeWorld(["lost"]);
        const request = await newRequest();
        const lost = await loseReply(world, request);
        expect(world.enqueued).toEqual([
          {
            orderId: lost.id,
            expiresAt: requireValue(lost.reservationHoldExpiresAt)
              .epochMilliseconds,
          },
        ]);
        expect(
          await world
            .cleanUp(lost, after(lost, { minutes: -1 }))
            .pipe(Effect.runPromise)
        ).toBe("not_due");
        expect(world.active()).toHaveLength(1);

        expect(await world.cleanUp(lost).pipe(Effect.runPromise)).toBe(
          "cancelled"
        );

        expect(world.active()).toEqual([]);
        expect(await onlyRowOf(request.booking.author)).toMatchObject({
          reservationState: "cancelled",
          cancellationCause: "hold_expired",
        });
      });

      test("the nightly sweep cancels it when its queued cleanup was lost", async () => {
        const world = makeWorld(["lost"]);
        const request = await newRequest();
        const lost = await loseReply(world, request);

        await world.sweep(after(lost, { hours: 3 }));

        expect(world.active()).toEqual([]);
      });

      test.each([
        ["one after the other", 1],
        ["at once", 2],
      ] as const)(
        "cleaning up twice, %s, cancels once",
        async (_, concurrency) => {
          const world = makeWorld(["lost"]);
          const request = await newRequest();
          const lost = await loseReply(world, request);

          const outcomes = await Effect.all(
            [world.cleanUp(lost), world.cleanUp(lost)],
            { concurrency }
          ).pipe(Effect.runPromise);

          expect(outcomes.toSorted()).toEqual(["cancelled", "not_due"]);
          expect(world.active()).toEqual([]);
          expect(
            world.requests.filter(
              (operation) => operation === "setReservationStatusIfMatches"
            )
          ).toHaveLength(1);
        }
      );

      test("finds a request that was cut off while Dotypos answered", async () => {
        const posted = await Effect.runPromise(Deferred.make<void>());
        const world = makeWorld([], (service) => ({
          createReservation: (input) =>
            service
              .createReservation(input)
              .pipe(
                Effect.andThen(Deferred.succeed(posted, undefined)),
                Effect.andThen(Effect.never)
              ),
        }));
        const request = await newRequest();
        await Effect.gen(function* () {
          const request_ = yield* Effect.forkChild(world.hold(request));
          yield* Deferred.await(posted);
          yield* Fiber.interrupt(request_);
        }).pipe(Effect.runPromise);
        const cut = await onlyRowOf(request.booking.author);
        expect(world.active()).toHaveLength(1);

        expect(await world.cleanUp(cut).pipe(Effect.runPromise)).toBe(
          "cancelled"
        );
        expect(world.active()).toEqual([]);
      });

      test("looks again for a late booking, and stops a day after the lost reply", async () => {
        const world = makeWorld(["late", "late"]);
        const request = await newRequest();
        const lost = await loseReply(world, request);

        // The queued cleanup finds nothing yet and asks to be delivered again.
        const again = await world
          .deliver(lost, after(lost, { minutes: 1 }))
          .pipe(Effect.flip, Effect.runPromise);
        expect(again).toMatchObject({
          _tag: "ReservationHoldCleanupDeferredError",
        });
        await world.landLateBooking();
        expect(
          await world
            .deliver(lost, after(lost, { minutes: 11 }))
            .pipe(Effect.runPromise)
        ).toBe("cancelled");
        expect(world.active()).toEqual([]);

        const other = await newRequest();
        const neverMade = await loseReply(world, other);
        await world.sweep(after(neverMade, { hours: 5 }));
        expect((await onlyRowOf(other.booking.author)).reservationState).toBe(
          "creating_hold"
        );
        await world.sweep(after(neverMade, { hours: 25 }));
        expect((await onlyRowOf(other.booking.author)).reservationState).toBe(
          "hold_expired"
        );
        const lookups = world.requests.length;
        await world.sweep(after(neverMade, { hours: 49 }));
        expect(world.requests).toHaveLength(lookups);
      });

      test("the nightly sweep stops looking bookings up while Dotypos is down", async () => {
        let lookups = 0;
        const world = makeWorld(["lost", "lost"], () => ({
          listReservations: () => {
            lookups += 1;
            return Effect.fail(
              new DotyposUnavailable({
                operation: "listReservations",
                reason: "timeout",
              })
            );
          },
        }));
        await loseReply(world, await newRequest());
        const lost = await loseReply(world, await newRequest());

        expect(await world.sweep(after(lost, { hours: 3 }))).toEqual({
          cancelled: 0,
          skipped: 0,
          failed: 1,
        });
        expect(lookups).toBe(1);
      });

      test("changes nothing when the lookup fails", async () => {
        const unavailable = new DotyposUnavailable({
          operation: "listReservations",
          reason: "timeout",
        });
        const world = makeWorld(["lost"], () => ({
          listReservations: () => Effect.fail(unavailable),
        }));
        const request = await newRequest();
        const lost = await loseReply(world, request);

        expect(
          await world.cleanUp(lost).pipe(Effect.flip, Effect.runPromise)
        ).toMatchObject({ cause: unavailable });
        expect(
          await world.hold(request).pipe(Effect.flip, Effect.runPromise)
        ).toBe(unavailable);

        expect(await onlyRowOf(request.booking.author)).toEqual(lost);
        expect(world.active()).toHaveLength(1);
      });
    });

    describe("never cancels a booking staff took over", () => {
      const expectLeftForStaff = async (
        world: ReturnType<typeof makeWorld>,
        lost: Row
      ) => {
        // Staff may still confirm meanwhile; the booking itself has to stay.
        const kept = () => world.active().map(({ id }) => id);
        const before = kept();
        // A repeated delivery and the nightly sweep leave it alone too.
        for (let run = 0; run < 2; run += 1) {
          expect(await world.cleanUp(lost).pipe(Effect.runPromise)).not.toBe(
            "cancelled"
          );
        }
        await world.sweep(after(lost, { hours: 30 }));
        expect(kept()).toEqual(before);
        expect(
          await onlyRowOf(requireValue(lost.authorAccountId))
        ).toMatchObject({ reservationState: "cancellation_failed" });
      };

      test.each([
        [
          "moved to another table",
          { _tableId: DotyposTableIdSchema.make("t2") },
        ],
        ["moved to another day", { startDate: "2099-07-01T07:00:00.000Z" }],
        ["given a longer note", { note: undefined }],
      ] as const)("%s but still unconfirmed", async (_, change) => {
        const world = makeWorld(["lost"]);
        const lost = await loseReply(world, await newRequest());
        const note = requireValue(world.active()[0]).note;
        world.staffEdit("note" in change ? { note: `${note}\nVIP` } : change);

        await expectLeftForStaff(world, lost);
      });

      test("two bookings that name the order", async () => {
        const world = makeWorld(["lost"]);
        const lost = await loseReply(world, await newRequest());
        const [booking] = world.active();
        await world.dotypos.service
          .createReservation({
            customerId: requireValue(booking?._customerId),
            tableId: DotyposTableIdSchema.make("t2"),
            startDate: new Date(requireValue(booking).startDate),
            endDate: new Date(requireValue(booking).endDate),
            seats: 1,
            status: "NEW",
            note: requireValue(booking?.note),
          })
          .pipe(Effect.runPromise);

        await expectLeftForStaff(world, lost);
      });

      test("confirmed before cleanup, as staff do when the customer paid at the desk", async () => {
        const world = makeWorld(["lost"]);
        const lost = await loseReply(world, await newRequest());
        world.staffEdit({ status: "CONFIRMED" });

        await expectLeftForStaff(world, lost);
      });

      test.each(["lost", "answered"] as const)(
        "confirmed while cleanup runs, after its reply was %s",
        async (reply) => {
          const world = makeWorld([reply], (service) => ({
            // Staff confirm between cleanup's read and its cancel.
            setReservationStatusIfMatches: (input) =>
              service
                .confirmReservation(input.reservationId)
                .pipe(
                  Effect.orDie,
                  Effect.andThen(service.setReservationStatusIfMatches(input))
                ),
            cancelReservation: (id) =>
              service
                .confirmReservation(id)
                .pipe(
                  Effect.orDie,
                  Effect.andThen(service.cancelReservation(id))
                ),
          }));
          const request = await newRequest();
          await world.hold(request).pipe(Effect.exit, Effect.runPromise);
          const row = await onlyRowOf(request.booking.author);

          await expectLeftForStaff(world, row);
          expect(world.active()[0]?.status).toBe("CONFIRMED");
        }
      );

      test("cancelled by staff ends the reservation without another cancel", async () => {
        const world = makeWorld(["lost"]);
        const request = await newRequest();
        const lost = await loseReply(world, request);
        world.staffEdit({ status: "CANCELLED" });

        await world.cleanUp(lost).pipe(Effect.runPromise);

        expect((await onlyRowOf(request.booking.author)).reservationState).toBe(
          "cancelled"
        );
        expect(world.requests).not.toContain("setReservationStatusIfMatches");
      });

      test("another order's booking of the same customer", async () => {
        const world = makeWorld(["answered", "late"]);
        const request = await newRequest();
        await world.hold(request).pipe(Effect.runPromise);
        const [other] = world.active();
        const lostRequest = await newRequest();
        const lost = await loseReply(world, {
          ...lostRequest,
          booking: {
            ...lostRequest.booking,
            customer: request.booking.customer,
          },
        });

        await world.cleanUp(lost).pipe(Effect.runPromise);

        expect(world.active()).toEqual([requireValue(other)]);
      });
    });

    test("a definite refusal still frees the draft for the next try", async () => {
      const refused = new DotyposUnavailable({
        operation: "createReservation",
        reason: "rate-limited",
      });
      let refuse = true;
      const world = makeWorld([], (service) => ({
        createReservation: (input) => {
          if (!refuse) return service.createReservation(input);
          refuse = false;
          return Effect.fail(refused);
        },
      }));
      const request = await newRequest();
      expect(
        await world.hold(request).pipe(Effect.flip, Effect.runPromise)
      ).toBe(refused);
      const draft = await onlyRowOf(request.booking.author);
      expect(draft.reservationState).toBe("draft");

      const retried = await world.hold(request).pipe(Effect.runPromise);

      expect(retried).toMatchObject({
        kind: "created",
        reservationId: draft.id,
      });
      // A normal booking makes no lookup.
      expect(world.requests).toEqual(["createReservation"]);
    });
  }
);
