import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";

import { afterEach, describe, expect, test } from "bun:test";
import {
  type CreateDotyposReservationInput,
  type DotyposConditionalWriteFailure,
  DotyposRejected,
  type DotyposReservation,
  DotyposReservationIdSchema,
  DotyposService,
  DotyposTableIdSchema,
  DotyposUnavailable,
  DotyposUncertain,
  DotyposVersionConflict,
  type IDotyposService,
} from "@deskohub/dotypos";
import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import { testEmailAddress } from "@deskohub/test-email";
import { deliverScheduledHoldCleanup } from "@deskohub/workspace-backend/features/checkout/backend/holds/reservation-hold-cleanup-delivery.test-utils";
import { reservationOrderIssuanceSchema } from "@deskohub/workspace-domain/features/reservation/reservation-order";
import { asc, eq, inArray } from "drizzle-orm";
import { Deferred, Effect, Fiber, Layer, Schedule, Schema } from "effect";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import { paymentAttempts, workspaceReservations } from "@/db/schema";
import { customerAgentClientIdSchema } from "@/features/account/backend/auth/customer-agent-authorization.service";
import type { CustomerAccountId } from "@/features/account/customer-account";
import { getAdministrationReservationStatus } from "@/features/administration/reservation-status";
import { recordCheckoutAnalytics } from "@/features/checkout/backend/analytics/checkout-analytics.service.mock";
import {
  ReservationHoldCleanupScheduleService,
  ReservationHoldCleanupService,
  UnpaidHoldRelease,
} from "@/features/checkout/backend/holds";
import { ProviderPaymentFinalizationService } from "@/features/checkout/backend/payment/provider-payment-finalization.service";
import { LatePaymentRecoveryRepository } from "@/features/checkout/backend/repositories/late-payment-recovery.repository";
import { PaymentLifecycleRepository } from "@/features/checkout/backend/repositories/payment-lifecycle.repository";
import { noSharedPaymentWindow } from "@/features/checkout/backend/repositories/qr-payment.test-utils";
import { WorkspaceTableAssignmentServiceMock } from "@/features/checkout/backend/reservation/workspace-table-assignment.service.mock";
import {
  checkoutAttemptIdSchema,
  checkoutSessionIdSchema,
  paymentAttemptIdSchema,
} from "@/features/checkout/checkout-identifiers";
import { checkoutDetailsSchema } from "@/features/checkout/schemas/checkout-details";
import { standaloneReservationOrderId } from "@/features/reservation/reservation-order-id.test-utils";
import { unusedTeamTableHolds } from "@/features/team-table/backend/team-table-services.test-utils";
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

const onAnotherDay = {
  reservation: Schema.decodeUnknownSync(reservationOrderIssuanceSchema("CZ"))({
    ...reservation,
    date: "2099-06-11",
  }),
  checkoutDetails: Schema.decodeUnknownSync(checkoutDetailsSchema)({
    ...checkoutDetails,
    reservation: { ...checkoutDetails.reservation, date: "2099-06-11" },
  }),
};

const lostReply = new DotyposUncertain({
  operation: "createReservation",
  request: "reservation.create",
  reason: "timeout",
});

/** Where a test lets another request in between two of a request's steps. */
const noPause: Effect.Effect<void> = Effect.void;
const pauses = { claimed: noPause, released: noPause, resolved: noPause };

describe.skipIf(!postgresDatabase)(
  "a booking Dotypos made whose reply was lost, on Postgres",
  () => {
    const postgres = requireTestDatabase(postgresDatabase);
    const authors: CustomerAccountId[] = [];

    const deleteReservations = async () => {
      if (authors.length === 0) return;
      await postgres.db
        .delete(workspaceReservations)
        .where(inArray(workspaceReservations.authorAccountId, authors))
        .pipe(Effect.runPromise);
      authors.length = 0;
    };

    afterEach(async () => {
      pauses.claimed = noPause;
      pauses.released = noPause;
      pauses.resolved = noPause;
      await deleteReservations();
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
          claimHoldCreation: (id: Row["id"]) =>
            repository
              .claimHoldCreation(id)
              .pipe(
                Effect.tap((claimedAt) =>
                  claimedAt ? pauses.claimed : Effect.void
                )
              ),
          releaseHoldCreation: (
            input: Parameters<typeof repository.releaseHoldCreation>[0]
          ) =>
            repository
              .releaseHoldCreation(input)
              .pipe(Effect.tap(() => pauses.released)),
          findSupersedableByAgentClient: (
            input: Parameters<
              typeof repository.findSupersedableByAgentClient
            >[0]
          ) =>
            Effect.suspend(() => pauses.resolved).pipe(
              Effect.andThen(repository.findSupersedableByAgentClient(input))
            ),
          selectExpiredHolds: ofThisSuite(repository.selectExpiredHolds),
          selectOverdueHoldCreations: ofThisSuite(
            repository.selectOverdueHoldCreations
          ),
          selectFailedHoldReleases: ofThisSuite(
            repository.selectFailedHoldReleases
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
        Layer.provide(unusedTeamTableHolds),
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
        Layer.provide(noSharedPaymentWindow),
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
          deliverScheduledHoldCleanup(
            {
              orderId: row.id,
              reservationHoldExpiresAtIso: requireValue(
                row.reservationHoldExpiresAt
              ).toString(),
            },
            checkedAt
          ).pipe(Effect.provide(cleanup)),
        sweep: (now: Temporal.Instant, limit = 25) =>
          ReservationHoldCleanupService.pipe(
            Effect.flatMap((service) =>
              service.sweepExpiredHolds({ now, limit })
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

      /** Tries again until it holds, and says how each try ended. */
      const tryTimes = async (
        world: ReturnType<typeof makeWorld>,
        request: HoldRequest,
        times: number
      ) => {
        const outcomes: string[] = [];
        for (let attempt = 0; attempt < times; attempt += 1) {
          outcomes.push(
            await world.hold(request).pipe(
              Effect.match({
                onFailure: (failure) => failure._tag,
                onSuccess: ({ kind }) => kind,
              }),
              Effect.runPromise
            )
          );
        }
        return outcomes;
      };
      const agentRequest = () =>
        newRequest({
          clientId: customerAgentClientIdSchema.make(
            "https://agent.example/client"
          ),
          selectionKey: agentSelectionKeySchema.make(
            `selection-${crypto.randomUUID()}`
          ),
        });

      test.each([
        ["the website or the app", () => newRequest()],
        ["an assistant", agentRequest],
      ] as const)(
        "%s holds once Dotypos works again, after any number of unclear answers",
        async (_, makeRequest) => {
          const world = makeWorld(["late", "late", "late", "late"]);
          const request = await makeRequest();

          expect(await tryTimes(world, request, 7)).toEqual([
            "DotyposUncertain",
            "DotyposUncertain",
            "DotyposUncertain",
            "DotyposUncertain",
            "created",
            "reused",
            "reused",
          ]);
          const [kept] = world.active();

          // Every booking that arrives after all is cancelled, not the kept one.
          await world.landLateBooking();
          expect(world.active()).toHaveLength(5);
          for (const row of await rowsOf(request.booking.author)) {
            if (row.reservationState === "creating_hold")
              await world.cleanUp(row).pipe(Effect.runPromise);
          }
          expect(world.active()).toEqual([requireValue(kept)]);
          expect(await tryTimes(world, request, 1)).toEqual(["reused"]);
          expect(world.active()).toHaveLength(1);
        }
      );

      test.each([
        ["an assistant", 2, agentRequest],
        ["an assistant", 3, agentRequest],
        ["the website or the app", 2, () => newRequest()],
        ["the website or the app", 3, () => newRequest()],
      ] as const)(
        "%s: %d calls at once share one hold, however they overlap",
        async (_, calls, makeRequest) => {
          for (let round = 0; round < 10; round += 1) {
            let creates = 0;
            const world = makeWorld([], (service) => ({
              createReservation: (input) => {
                creates += 1;
                return creates === 1
                  ? Effect.sleep("40 millis").pipe(
                      Effect.andThen(Effect.fail(lostReply))
                    )
                  : service.createReservation(input);
              },
            }));
            const request = await makeRequest();

            await Effect.forEach(
              Array.from({ length: calls }, (__, call) => call),
              (call) =>
                Effect.sleep(`${(call * (round * 7 + 3)) % 40} millis`).pipe(
                  Effect.andThen(world.hold(request)),
                  Effect.exit
                ),
              { concurrency: "unbounded" }
            ).pipe(Effect.runPromise);

            expect((await tryTimes(world, request, 2)).at(-1)).toBe("reused");
            expect(world.active()).toHaveLength(1);
            // The next round's stand-in numbers its bookings from the start.
            await deleteReservations();
          }
        }
      );

      test.each([
        ["a session of its own", "pending"],
        ["the assistant's session", "failed"],
      ] as const)(
        "an assistant that goes back to a lost booking keeps only it, with the other hold in %s",
        async (_, earlierPayment) => {
          const world = makeWorld(["answered", "lost"]);
          // Another day: a visit whose payment is open is never booked again.
          const earlier = { ...(await agentRequest()), ...onAnotherDay };
          const { agent } = earlier.booking;
          const selecting = (reservation: HoldRequest["reservation"]) => ({
            ...earlier,
            checkoutDetails,
            reservation,
            booking: {
              ...earlier.booking,
              agent: {
                clientId: requireValue(agent).clientId,
                selectionKey: agentSelectionKeySchema.make(
                  `selection-${crypto.randomUUID()}`
                ),
              },
            },
          });
          const setEarlierPayment = (paymentState: Row["paymentState"]) =>
            postgres.db
              .update(workspaceReservations)
              .set({ paymentState })
              .where(
                eq(
                  workspaceReservations.agentSelectionKey,
                  requireValue(agent).selectionKey
                )
              );
          const lost = selecting(reservationWithCoffee);

          const back = await Effect.gen(function* () {
            yield* world.hold(earlier);
            yield* setEarlierPayment("pending");
            expect(yield* world.hold(lost).pipe(Effect.flip)).toBe(lostReply);
            yield* setEarlierPayment(earlierPayment);
            yield* world.hold(selecting(reservation));
            return yield* world.hold(lost);
          }).pipe(Effect.runPromise);

          const held = (await rowsOf(earlier.booking.author)).filter(
            ({ reservationState, paymentState }) =>
              reservationState === "held" && paymentState === "not_started"
          );
          expect(back).toMatchObject({
            kind: "reused",
            reservation: { id: held[0]?.id },
            earlierBookingReleased: true,
          });
          expect(held.map((row) => row.agentSelectionKey)).toEqual([
            lost.booking.agent.selectionKey,
          ]);
          expect(world.active()).toHaveLength(
            earlierPayment === "pending" ? 2 : 1
          );
        }
      );

      test("an assistant's call that started before a lost create follows the call after it", async () => {
        const gate = () => Effect.runPromise(Deferred.make<void>());
        const [resolved, proceed] = await Promise.all([gate(), gate()]);
        const world = makeWorld(["late"]);
        const request = await agentRequest();
        // The first call has seen no reservation of the request yet.
        pauses.resolved = Effect.suspend(() => {
          pauses.resolved = noPause;
          return Deferred.succeed(resolved, undefined).pipe(
            Effect.andThen(Deferred.await(proceed))
          );
        });

        const slow = await Effect.gen(function* () {
          const call = yield* Effect.forkChild(world.hold(request));
          yield* Deferred.await(resolved);
          expect(yield* world.hold(request).pipe(Effect.flip)).toBe(lostReply);
          expect((yield* world.hold(request)).kind).toBe("created");
          yield* Deferred.succeed(proceed, undefined);
          return yield* Fiber.join(call);
        }).pipe(Effect.runPromise);

        expect(slow.kind).toBe("reused");
        expect(await tryTimes(world, request, 2)).toEqual(["reused", "reused"]);
        expect(world.active()).toHaveLength(1);
      });

      test("another selection still replaces the hold once the unclear one is cleaned up", async () => {
        const world = makeWorld(["late"]);
        const request = await newRequest();
        const lost = await loseReply(world, request);
        expect(await tryTimes(world, request, 1)).toEqual(["created"]);
        await world.landLateBooking();
        await world.cleanUp(lost).pipe(Effect.runPromise);
        expect(world.active()).toHaveLength(1);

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
        expect(world.active()).toHaveLength(1);
      });

      test("a failed cancel of a lost booking leaves the attempt its new hold", async () => {
        let refuse = true;
        const world = makeWorld(["late", "answered"], (service) => ({
          setReservationStatusIfMatches: (input) => {
            if (!refuse) return service.setReservationStatusIfMatches(input);
            refuse = false;
            return Effect.fail(
              new DotyposUnavailable({
                operation: "setReservationStatusIfMatches",
                reason: "timeout",
              })
            );
          },
        }));
        const request = await newRequest();
        const lost = await loseReply(world, request);
        await world.landLateBooking();
        await world.cleanUp(lost).pipe(Effect.exit, Effect.runPromise);
        await world.cleanUp(lost).pipe(Effect.runPromise);
        expect(world.active()).toEqual([]);

        // A hold that expires still leaves the attempt one more.
        expect(await tryTimes(world, request, 1)).toEqual(["created"]);
        const held = (await rowsOf(request.booking.author)).find(
          ({ reservationState }) => reservationState === "held"
        );
        await world.cleanUp(requireValue(held)).pipe(Effect.runPromise);

        expect(await tryTimes(world, request, 2)).toEqual([
          "created",
          "reused",
        ]);
        expect(world.active()).toHaveLength(1);
      });

      test("cleanup settling an unclear answer between tries doesn't refuse the next one", async () => {
        const world = makeWorld(["late", "late", "late"]);
        const request = await newRequest();
        for (let attempt = 0; attempt < 3; attempt += 1) {
          expect(await tryTimes(world, request, 1)).toEqual([
            "DotyposUncertain",
          ]);
          await world.landLateBooking();
          for (const row of await rowsOf(request.booking.author))
            await world.cleanUp(row).pipe(Effect.runPromise);
          expect(world.active()).toEqual([]);
        }

        expect(await tryTimes(world, request, 2)).toEqual([
          "created",
          "reused",
        ]);
        expect(world.active()).toHaveLength(1);
      });

      test("an unclear answer leaves the attempt its new hold after one expires", async () => {
        const world = makeWorld(["late", "answered", "late"]);
        const request = await newRequest();
        expect(await tryTimes(world, request, 2)).toEqual([
          "DotyposUncertain",
          "created",
        ]);
        const held = (await rowsOf(request.booking.author)).find(
          ({ reservationState }) => reservationState === "held"
        );
        await world.cleanUp(requireValue(held)).pipe(Effect.runPromise);

        expect(await tryTimes(world, request, 3)).toEqual([
          "DotyposUncertain",
          "created",
          "reused",
        ]);
        expect(world.active()).toHaveLength(1);
      });

      test("tries at once agree when the booking lands between their lookups", async () => {
        const emptyLookup = await Effect.runPromise(Deferred.make<void>());
        const landed = await Effect.runPromise(Deferred.make<void>());
        let lookups = 0;
        const world = makeWorld(["late"], (service) => ({
          listReservations: (options) => {
            lookups += 1;
            // The first try finds nothing, then the second adopts first.
            return lookups === 1
              ? service.listReservations(options).pipe(
                  Effect.tap(() => Deferred.succeed(emptyLookup, undefined)),
                  Effect.tap(() => Deferred.await(landed))
                )
              : service.listReservations(options);
          },
        }));
        const request = await newRequest();
        await loseReply(world, request);

        const outcomes = await Effect.gen(function* () {
          const first = yield* Effect.forkChild(world.hold(request));
          yield* Deferred.await(emptyLookup);
          yield* Effect.promise(() => world.landLateBooking());
          const second = yield* world.hold(request);
          yield* Deferred.succeed(landed, undefined);
          return [second.kind, (yield* Fiber.join(first)).kind];
        }).pipe(Effect.runPromise);

        expect(outcomes).toEqual(["reused", "reused"]);
        expect(world.active()).toHaveLength(1);
        await onlyRowOf(request.booking.author);
      });

      test("a try never marks another try's running create", async () => {
        const refused = new DotyposUnavailable({
          operation: "createReservation",
          reason: "rate-limited",
        });
        const gate = () => Effect.runPromise(Deferred.make<void>());
        const [refusing, refuse, reclaimed, landed, answer] = await Promise.all(
          [gate(), gate(), gate(), gate(), gate()]
        );
        let creates = 0;
        const world = makeWorld([], (service) => ({
          createReservation: (input) => {
            creates += 1;
            return creates === 1
              ? Deferred.succeed(refusing, undefined).pipe(
                  Effect.andThen(Deferred.await(refuse)),
                  Effect.andThen(Effect.fail(refused))
                )
              : service.createReservation(input).pipe(
                  Effect.tap(() => Deferred.succeed(landed, undefined)),
                  Effect.tap(() => Deferred.await(answer))
                );
          },
        }));
        const request = await newRequest();

        const outcomes = await Effect.gen(function* () {
          const first = yield* Effect.forkChild(
            world.hold(request).pipe(Effect.flip)
          );
          yield* Deferred.await(refusing);
          pauses.claimed = Deferred.succeed(reclaimed, undefined).pipe(
            Effect.asVoid
          );
          // The refused try stops right after it frees the draft, until the
          // waiting one has claimed it.
          pauses.released = Deferred.await(reclaimed);
          const second = yield* Effect.forkChild(world.hold(request));
          yield* Effect.sleep("300 millis");
          yield* Deferred.succeed(refuse, undefined);
          expect(yield* Fiber.join(first)).toBe(refused);
          yield* Deferred.await(landed);
          expect(
            yield* Effect.promise(() => onlyRowOf(request.booking.author))
          ).toMatchObject({
            reservationState: "creating_hold",
            failureCode: null,
          });
          const third = yield* Effect.forkChild(world.hold(request));
          yield* Effect.sleep("300 millis");
          yield* Deferred.succeed(answer, undefined);
          return [
            (yield* Fiber.join(second)).kind,
            (yield* Fiber.join(third)).kind,
          ];
        }).pipe(Effect.runPromise);

        expect(outcomes).toEqual(["created", "reused"]);
        expect(world.active()).toHaveLength(1);
        expect(await onlyRowOf(request.booking.author)).toMatchObject({
          reservationState: "held",
          dotyposReservationId: world.active()[0]?.id,
        });
      });

      test.each([
        ["taken over by another try", "reused"],
        ["given up by another try", "created"],
      ] as const)(
        "a create answered long after its booking was %s cancels only its own",
        async (_, kind) => {
          const gate = () => Effect.runPromise(Deferred.make<void>());
          const [landed, answer] = await Promise.all([gate(), gate()]);
          let creates = 0;
          const world = makeWorld([], (service) => ({
            createReservation: (input) => {
              creates += 1;
              if (creates > 1) return service.createReservation(input);
              const pause = Deferred.succeed(landed, undefined).pipe(
                Effect.andThen(Deferred.await(answer))
              );
              return kind === "reused"
                ? service.createReservation(input).pipe(Effect.tap(() => pause))
                : pause.pipe(Effect.andThen(service.createReservation(input)));
            },
          }));
          const request = await newRequest();

          const outcome = await Effect.gen(function* () {
            const slow = yield* Effect.forkChild(
              world.hold(request).pipe(Effect.exit)
            );
            yield* Deferred.await(landed);
            // The other try counts the creation as dead.
            yield* postgres.db
              .update(workspaceReservations)
              .set({ updatedAt: Temporal.Now.instant().subtract({ hours: 1 }) })
              .where(
                eq(
                  workspaceReservations.authorAccountId,
                  request.booking.author
                )
              );
            const other = yield* Effect.forkChild(world.hold(request));
            // It has settled the creation, and may wait for the slow create's
            // place in the booking queue.
            yield* Effect.promise(() => rowsOf(request.booking.author)).pipe(
              Effect.repeat({
                until: ([first]) =>
                  first?.reservationState === "held" ||
                  Boolean(first?.failureCode),
                schedule: Schedule.spaced("50 millis"),
              }),
              Effect.timeout("5 seconds")
            );
            yield* Deferred.succeed(answer, undefined);
            yield* Fiber.join(slow);
            return (yield* Fiber.join(other)).kind;
          }).pipe(Effect.runPromise);

          expect(outcome).toBe(kind);
          const held = (await rowsOf(request.booking.author)).filter(
            ({ reservationState }) => reservationState === "held"
          );
          expect(held.map((row) => row.dotyposReservationId)).toEqual(
            world.active().map(({ id }) => id)
          );
          expect(world.active()).toHaveLength(1);
        }
      );

      test("a new booking's stamps differ by microseconds, also across a millisecond", async () => {
        const world = makeWorld(["lost"]);
        const request = await newRequest();
        await loseReply(world, request);
        const booking = requireValue(world.active()[0]);
        world.dotypos.reservations.set(booking.id, {
          ...booking,
          created: "2026-11-28T02:28:53.792995Z",
          versionDate: "2026-11-28T02:28:53.793005Z",
        });

        expect(await tryTimes(world, request, 1)).toEqual(["reused"]);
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
        const request = await agentRequest();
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

      test("neither it nor the nightly sweep cancels the booking a late payment is confirming", async () => {
        const world = makeWorld(["lost"]);
        const request = await newRequest();
        await loseReply(world, request);
        await world.hold(request).pipe(Effect.runPromise);
        const held = await onlyRowOf(request.booking.author);
        const [original] = world.active();
        const attemptId = paymentAttemptIdSchema.make(crypto.randomUUID());
        await postgres.db
          .insert(paymentAttempts)
          .values({
            id: attemptId,
            orderId: standaloneReservationOrderId(held.id),
            workspaceReservationId: held.id,
            provider: "nexi",
            providerOrderId: attemptId,
            state: "failed",
            failureCode: "nexi_payment_failed",
            amountValue: 29_000,
            amountExponent: 2,
            currency: "CZK",
          })
          .pipe(Effect.runPromise);
        await postgres.db
          .update(workspaceReservations)
          .set({ paymentState: "failed", activePaymentAttemptId: attemptId })
          .where(eq(workspaceReservations.id, held.id))
          .pipe(Effect.runPromise);
        const recover = <A, E>(
          use: (
            recoveries: LatePaymentRecoveryRepository["Service"]
          ) => Effect.Effect<A, E>
        ) =>
          Effect.flatMap(LatePaymentRecoveryRepository, use).pipe(
            Effect.provide(
              LatePaymentRecoveryRepository.Default.pipe(
                Layer.provide(postgres.layer)
              )
            ),
            Effect.runPromise
          );
        /** Every job that cancels unpaid bookings, long after the deadline. */
        const cleanUpEverything = async () => {
          await world.cleanUp(held).pipe(Effect.runPromise);
          await world.sweep(after(held, { hours: 3 }));
          await world.sweep(after(held, { hours: 30 }));
        };

        try {
          await world.cleanUp(held).pipe(Effect.runPromise);
          expect(world.active()).toEqual([]);
          const settlement = {
            paymentAttemptId: attemptId,
            workspaceReservationId: held.id,
          };
          await recover((recoveries) =>
            recoveries.start({
              ...settlement,
              verifiedPaidAt: Temporal.Now.instant(),
            })
          );
          await recover((recoveries) =>
            recoveries.claim({
              paymentAttemptId: attemptId,
              staleProcessingBefore: Temporal.Now.instant(),
            })
          );
          // Recovery books the same order again, before it can record that.
          const replacement = {
            ...requireValue(original),
            id: DotyposReservationIdSchema.make(crypto.randomUUID()),
            status: "CONFIRMED",
          } satisfies DotyposReservation;
          world.dotypos.reservations.set(replacement.id, replacement);
          await cleanUpEverything();
          expect(world.active()).toEqual([replacement]);

          await recover((recoveries) =>
            recoveries.completeWithReplacement({
              ...settlement,
              recoveredDotyposReservationId: replacement.id,
              reservationState: "confirmed",
              completedAt: Temporal.Now.instant(),
            })
          );
          await cleanUpEverything();
          expect(world.active()).toEqual([replacement]);
          expect(await onlyRowOf(request.booking.author)).toMatchObject({
            reservationState: "confirmed",
            paymentState: "paid",
            dotyposReservationId: replacement.id,
          });
        } finally {
          for (const statement of [
            "delete from late_payment_recoveries where workspace_reservation_id = $1",
            "update workspace_reservations set active_payment_attempt_id = null where id = $1",
            "delete from payment_attempts where workspace_reservation_id = $1",
          ])
            await postgres.pool.query(statement, [held.id]);
        }
      });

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

      test("the nightly sweep passes over a lookup Dotypos always refuses", async () => {
        const refused = new DotyposRejected({
          operation: "listReservations",
          request: "reservations.list",
          reason: "invalid-response",
        });
        const bad = await newRequest();
        const world = makeWorld(["lost", "lost"], (service) => ({
          listReservations: (options) =>
            options?.customerId === bad.booking.customer
              ? Effect.fail(refused)
              : service.listReservations(options),
        }));
        await loseReply(world, bad);
        const newer = await newRequest();
        const lost = await loseReply(world, newer);

        expect(await world.sweep(after(lost, { hours: 3 }))).toEqual({
          cancelled: 1,
          skipped: 0,
          failed: 1,
        });
        expect((await onlyRowOf(newer.booking.author)).reservationState).toBe(
          "cancelled"
        );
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

    describe("when Dotypos keeps refusing to cancel an unpaid hold", () => {
      const refusal = new DotyposRejected({
        operation: "setReservationStatusIfMatches",
        request: "reservation.patch",
        reason: "invalid-request",
      });
      const unreachable = new DotyposUnavailable({
        operation: "setReservationStatusIfMatches",
        reason: "timeout",
      });

      /** Holds whose queued cleanup failed; `refuseWith` sets later answers. */
      const failCleanups = async (count = 1) => {
        let failure: DotyposConditionalWriteFailure | null = refusal;
        let readFailure: DotyposRejected | null = null;
        const cancels: string[] = [];
        const world = makeWorld([], (service) => ({
          getReservationWithoutCustomer: (id) =>
            Effect.suspend(() =>
              readFailure
                ? Effect.fail(readFailure)
                : service.getReservationWithoutCustomer(id)
            ),
          setReservationStatusIfMatches: (input) =>
            Effect.suspend(() => {
              cancels.push(input.reservationId);
              return failure
                ? Effect.fail(failure)
                : service.setReservationStatusIfMatches(input);
            }),
        }));
        const holds: Row[] = [];
        for (let made = 0; made < count; made += 1) {
          const request = await newRequest();
          await world.hold(request).pipe(Effect.runPromise);
          const row = await onlyRowOf(request.booking.author);
          await world.cleanUp(row).pipe(Effect.flip, Effect.runPromise);
          holds.push(row);
        }
        cancels.length = 0;
        const refuseWith = (next: typeof failure) => {
          failure = next;
        };
        const failReadWith = (next: typeof readFailure) => {
          readFailure = next;
        };
        return {
          refuseWith,
          failReadWith,
          cancels,
          world,
          holds,
          hold: requireValue(holds[0]),
        };
      };
      const stored = (row: Row) => onlyRowOf(requireValue(row.authorAccountId));
      const statusGroupOf = async (row: Row) =>
        getAdministrationReservationStatus(await stored(row)).group;

      test("the nightly sweep releases it a day after its deadline, and staff no longer have to look", async () => {
        const { refuseWith, cancels, hold, world } = await failCleanups();
        refuseWith(null);
        expect(await statusGroupOf(hold)).toBe("attention");

        await world.sweep(after(hold, { hours: 23 }));
        expect(cancels).toEqual([]);
        expect(world.active()).toHaveLength(1);

        expect(await world.sweep(after(hold, { hours: 25 }))).toEqual({
          cancelled: 1,
          skipped: 0,
          failed: 0,
        });
        expect(world.active()).toEqual([]);
        expect((await stored(hold)).reservationState).toBe("cancelled");
        expect(await statusGroupOf(hold)).not.toBe("attention");
      });

      test.each([
        [
          "invalid-request",
          new DotyposRejected({
            operation: "setReservationStatusIfMatches",
            request: "reservation.patch",
            reason: "invalid-request",
          }),
        ],
        [
          "not-found",
          new DotyposRejected({
            operation: "setReservationStatusIfMatches",
            request: "reservation.patch",
            reason: "not-found",
          }),
        ],
      ] as const)(
        "a definite rejection (%s) leaves the hold for staff and the second night no longer selects it",
        async (_, definiteRejection) => {
          const { refuseWith, cancels, hold, world } = await failCleanups();
          refuseWith(definiteRejection);

          expect(await world.sweep(after(hold, { hours: 25 }))).toEqual({
            cancelled: 0,
            skipped: 0,
            failed: 1,
          });
          expect(await stored(hold)).toMatchObject({
            reservationState: "cancellation_failed",
            holdOutcome: "left_for_staff",
          });
          expect(await statusGroupOf(hold)).toBe("attention");
          expect(cancels).toHaveLength(1);

          // The second night no longer selects the booking, even once Dotypos
          // would accept the cancel.
          expect(await world.sweep(after(hold, { hours: 49 }))).toEqual({
            cancelled: 0,
            skipped: 0,
            failed: 0,
          });
          refuseWith(null);
          expect(await world.sweep(after(hold, { hours: 73 }))).toEqual({
            cancelled: 0,
            skipped: 0,
            failed: 0,
          });
          expect(cancels).toHaveLength(1);
          expect(world.active()).toHaveLength(1);
          expect(await statusGroupOf(hold)).toBe("attention");
        }
      );

      test.each([
        [
          "timeout",
          new DotyposUnavailable({
            operation: "setReservationStatusIfMatches",
            request: "reservation.patch",
            reason: "timeout",
          }),
          { cancelled: 0, skipped: 0, failed: 1 },
        ],
        [
          "connection loss",
          new DotyposUnavailable({
            operation: "setReservationStatusIfMatches",
            request: "reservation.patch",
            reason: "transport",
          }),
          { cancelled: 0, skipped: 0, failed: 1 },
        ],
        [
          "5xx server error",
          new DotyposUnavailable({
            operation: "setReservationStatusIfMatches",
            request: "reservation.patch",
            reason: "server",
          }),
          { cancelled: 0, skipped: 0, failed: 1 },
        ],
        [
          "429 rate limit",
          new DotyposUnavailable({
            operation: "setReservationStatusIfMatches",
            request: "reservation.patch",
            reason: "rate-limited",
          }),
          { cancelled: 0, skipped: 0, failed: 1 },
        ],
        [
          "unclear write outcome",
          new DotyposUncertain({
            operation: "setReservationStatusIfMatches",
            request: "reservation.patch",
            reason: "server",
          }),
          { cancelled: 0, skipped: 0, failed: 1 },
        ],
        [
          "replay conflict",
          new DotyposUncertain({
            operation: "setReservationStatusIfMatches",
            request: "reservation.patch",
            reason: "conflict-after-replay",
          }),
          { cancelled: 0, skipped: 0, failed: 1 },
        ],
        [
          "auth failure (401/403)",
          new DotyposRejected({
            operation: "setReservationStatusIfMatches",
            request: "reservation.patch",
            reason: "unauthorized",
          }),
          { cancelled: 0, skipped: 0, failed: 1 },
        ],
        [
          "412 version conflict",
          new DotyposVersionConflict({
            operation: "setReservationStatusIfMatches",
            request: "reservation.patch",
          }),
          { cancelled: 0, skipped: 1, failed: 0 },
        ],
      ] as const)(
        "stays retryable across nights after %s, then cancels once Dotypos answers",
        async (_, retryableFailure, firstNightSummary) => {
          const { refuseWith, cancels, hold, world } = await failCleanups();
          refuseWith(retryableFailure);

          for (const hours of [25, 49]) {
            expect(await world.sweep(after(hold, { hours }))).toEqual(
              firstNightSummary
            );
            expect(await stored(hold)).toMatchObject({
              reservationState: "cancellation_failed",
              holdOutcome: null,
            });
            expect(await statusGroupOf(hold)).toBe("attention");
          }
          const attemptsBeforeRecovery = cancels.length;
          expect(attemptsBeforeRecovery).toBeGreaterThanOrEqual(2);

          refuseWith(null);
          expect(await world.sweep(after(hold, { hours: 73 }))).toEqual({
            cancelled: 1,
            skipped: 0,
            failed: 0,
          });
          expect(world.active()).toEqual([]);
          expect((await stored(hold)).reservationState).toBe("cancelled");
          await world.sweep(after(hold, { hours: 97 }));
          expect(cancels).toHaveLength(attemptsBeforeRecovery + 1);
        }
      );

      test("stays retryable across nights after an unreadable read response, then cancels once Dotypos answers", async () => {
        const { refuseWith, failReadWith, hold, world } = await failCleanups();
        refuseWith(null);
        failReadWith(
          new DotyposRejected({
            operation: "getReservationWithoutCustomer",
            request: "reservation.get",
            reason: "invalid-response",
          })
        );

        for (const hours of [25, 49]) {
          expect(await world.sweep(after(hold, { hours }))).toEqual({
            cancelled: 0,
            skipped: 0,
            failed: 1,
          });
          expect(await stored(hold)).toMatchObject({
            reservationState: "cancellation_failed",
            holdOutcome: null,
          });
          expect(await statusGroupOf(hold)).toBe("attention");
        }

        failReadWith(null);
        expect(await world.sweep(after(hold, { hours: 73 }))).toEqual({
          cancelled: 1,
          skipped: 0,
          failed: 0,
        });
        expect(world.active()).toEqual([]);
        expect((await stored(hold)).reservationState).toBe("cancelled");
      });

      test("a run cut off in the middle is finished the next night", async () => {
        const { refuseWith, hold, world } = await failCleanups();
        refuseWith(null);
        await postgres.db
          .update(workspaceReservations)
          .set({
            reservationState: "cancelling",
            updatedAt: Temporal.Now.instant().subtract({ hours: 24 }),
          })
          .where(eq(workspaceReservations.id, hold.id))
          .pipe(Effect.runPromise);

        await world.sweep(after(hold, { hours: 49 }));

        expect((await stored(hold)).reservationState).toBe("cancelled");
        expect(world.active()).toEqual([]);
      });

      test.each([
        ["confirmed", { status: "CONFIRMED" }],
        [
          "moved to another table",
          { _tableId: DotyposTableIdSchema.make("t2") },
        ],
        ["moved to another time", { startDate: "2099-07-01T07:00:00.000Z" }],
        ["gave other seats", { seats: "3" }],
        ["wrote a note on", { note: "paid at desk" }],
      ] as const)(
        "one that staff %s stays booked and on their list, and is read once",
        async (_, change) => {
          const { refuseWith, cancels, hold, world } = await failCleanups();
          refuseWith(null);
          world.staffEdit(change);
          const reads = () =>
            world.requests.filter(
              (operation) => operation === "getReservationWithoutCustomer"
            ).length;
          const readBefore = reads();

          for (const hours of [25, 49, 73])
            await world.sweep(after(hold, { hours }));

          expect(cancels).toEqual([]);
          expect(world.active()).toHaveLength(1);
          expect(reads() - readBefore).toBe(1);
          expect(await stored(hold)).toMatchObject({
            reservationState: "cancellation_failed",
            holdOutcome: "left_for_staff",
          });
          expect(await statusGroupOf(hold)).toBe("attention");
        }
      );

      test("one that staff change while the sweep cancels it stays booked", async () => {
        let edits = false;
        const world = makeWorld([], (service) => ({
          setReservationStatusIfMatches: (input) =>
            Effect.suspend(() => {
              if (!edits) return Effect.fail(refusal);
              world.staffEdit({ _tableId: DotyposTableIdSchema.make("t2") });
              return service.setReservationStatusIfMatches(input);
            }),
        }));
        const request = await newRequest();
        await world.hold(request).pipe(Effect.runPromise);
        const hold = await onlyRowOf(request.booking.author);
        await world.cleanUp(hold).pipe(Effect.flip, Effect.runPromise);
        edits = true;

        await world.sweep(after(hold, { hours: 25 }));

        expect(world.active()).toHaveLength(1);
        expect((await stored(hold)).holdOutcome).toBe("left_for_staff");
      });

      test.each([
        ["at pay, without a payment", "not_started", -5, "cancelled"],
        ["at pay, with a failed payment", "failed", -5, "cancelled"],
        ["just after its deadline", "not_started", 4, "cancelled"],
        ["later", "not_started", 6, "cancellation_failed"],
        ["later, with a failed payment", "failed", 6, "cancellation_failed"],
      ] as const)(
        "one that changed %s",
        async (_, paymentState, minutes, reservationState) => {
          const { refuseWith, hold, world } = await failCleanups();
          refuseWith(null);
          await postgres.db
            .update(workspaceReservations)
            .set({ paymentState })
            .where(eq(workspaceReservations.id, hold.id))
            .pipe(Effect.runPromise);
          const booking = requireValue(world.active()[0]);
          world.dotypos.reservations.set(booking.id, {
            ...booking,
            versionDate: after(hold, { minutes }).toString(),
          });

          await world.sweep(after(hold, { hours: 25 }));

          expect((await stored(hold)).reservationState).toBe(reservationState);
        }
      );

      test("an unreadable old booking doesn't keep the others waiting", async () => {
        const { refuseWith, hold, holds, world } = await failCleanups(2);
        refuseWith(null);
        await postgres.pool.query(
          "update workspace_reservations set reservation_details = '{}' where id = $1",
          [hold.id]
        );

        expect(await world.sweep(after(hold, { hours: 25 }))).toEqual({
          cancelled: 1,
          skipped: 0,
          failed: 0,
        });
        expect((await stored(requireValue(holds[1]))).reservationState).toBe(
          "cancelled"
        );
      });

      test("a lost booking whose lookup keeps failing doesn't keep it waiting", async () => {
        let refuses = true;
        const world = makeWorld(["answered", "lost"], (service) => ({
          setReservationStatusIfMatches: (input) =>
            refuses
              ? Effect.fail(refusal)
              : service.setReservationStatusIfMatches(input),
          listReservations: () => Effect.fail(unreachable),
        }));
        const request = await newRequest();
        await world.hold(request).pipe(Effect.runPromise);
        const hold = await onlyRowOf(request.booking.author);
        await world.cleanUp(hold).pipe(Effect.flip, Effect.runPromise);
        await loseReply(world, await newRequest());
        refuses = false;

        expect(await world.sweep(after(hold, { hours: 25 }))).toEqual({
          cancelled: 1,
          skipped: 0,
          failed: 1,
        });
        expect((await stored(hold)).reservationState).toBe("cancelled");
      });

      test("bookings whose retry keeps failing don't keep the others waiting", async () => {
        const { refuseWith, hold, holds, world } = await failCleanups(3);
        refuseWith(
          new DotyposUncertain({
            operation: "setReservationStatusIfMatches",
            request: "reservation.patch",
            reason: "timeout",
          })
        );
        const now = after(hold, { hours: 25 });
        const triedFirst = await world.sweep(now, 2);
        expect(triedFirst.failed).toBe(2);
        refuseWith(null);

        await world.sweep(now, 1);

        // The one that hadn't been tried comes before the two that had.
        expect((await stored(requireValue(holds[2]))).reservationState).toBe(
          "cancelled"
        );
        expect(world.active()).toHaveLength(2);
      });

      test("the sweep stops at the first one while Dotypos is down", async () => {
        const { refuseWith, cancels, hold, world } = await failCleanups(3);
        refuseWith(unreachable);

        expect(await world.sweep(after(hold, { hours: 25 }))).toEqual({
          cancelled: 0,
          skipped: 0,
          failed: 1,
        });
        expect(cancels).toHaveLength(1);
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
