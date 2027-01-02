import { noSharedPaymentWindow } from "@/features/checkout/backend/repositories/qr-payment.test-utils";
import { CoworkPassesReleaseGate } from "@/features/passes/backend/cowork-passes-release-gate";
import {
  unreleasedTeamTables,
  unusedTeamTableHolds,
} from "@/features/team-table/backend/team-table-services.test-utils";
import { requireValue } from "@/shared/testing/require-value.test-utils";
import {
  dotyposCreatedReservationFixture,
  dotyposHoldFixture,
} from "./workspace-reservation.test-utils";
import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";

import { afterEach, describe, expect, type Mock, mock, test } from "bun:test";
import { PostHogDistinctId } from "@deskohub/analytics-posthog/identifiers";
import {
  type DotyposReservation,
  type DotyposReservationId,
  DotyposReservationIdSchema,
  type DotyposReservationStatus,
  DotyposService,
  DotyposTableIdSchema,
  DotyposTableSchema,
  DotyposUnavailable,
  DotyposUncertain,
} from "@deskohub/dotypos";
import { NexiOrderIdSchema } from "@deskohub/nexi";
import { testEmailAddress } from "@deskohub/test-email";
import { deliverScheduledHoldCleanup } from "@deskohub/workspace-backend/features/checkout/backend/holds/reservation-hold-cleanup-delivery.test-utils";
import { latePaymentMoneyAnswering } from "@deskohub/workspace-backend/features/checkout/backend/payment/late-payment-money.test-utils";
import { reconcileTeamTableHolds } from "@deskohub/workspace-backend/features/team-table/backend/reconcile-team-table-holds";
import type { OwnBookingChoice } from "@deskohub/workspace-domain/features/checkout/existing-booking";
import { normalizedOfficeReservationOrderSchema } from "@deskohub/workspace-domain/features/reservation/normalized-reservation-order";
import { reservationOrderIssuanceSchema } from "@deskohub/workspace-domain/features/reservation/reservation-order";
import { and, asc, eq, inArray, ne } from "drizzle-orm";
import { Effect, Fiber, Latch, Layer, Ref, Result, Schema } from "effect";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import {
  latePaymentRecoveries,
  paymentAttempts,
  teamTableHoldClaims,
  workspaceReservations,
} from "@/db/schema";
import {
  holdsCustomerAccountSection,
  WorkspaceLockSections,
} from "@/db/workspace-locks";
import { customerAgentClientIdSchema } from "@/features/account/backend/auth/customer-agent-authorization.service";
import type { CustomerAccountId } from "@/features/account/customer-account";
import { AccountingDocumentSnapshots } from "@/features/accounting/backend/accounting-document-snapshots";
import { makeCoworkInvoiceDocument } from "@/features/accounting/invoice.test-utils";
import { recordCheckoutAnalytics } from "@/features/checkout/backend/analytics/checkout-analytics.service.mock";
import { payStateDefaultTtlMilliseconds } from "@/features/checkout/backend/checkout";
import { deriveCheckoutAttemptKeys } from "@/features/checkout/backend/checkout/checkout-lookup-keys.server";
import { ReservationFulfillment } from "@/features/checkout/backend/fulfillment/reservation-fulfillment.service";
import {
  ReservationHoldCleanupScheduleService,
  ReservationHoldCleanupService,
  UnpaidHoldRelease,
} from "@/features/checkout/backend/holds";
import { holdReleaseDotypos } from "@/features/checkout/backend/holds/hold-release-dotypos.test-utils";
import { LatePaymentRecoveryService } from "@/features/checkout/backend/payment/late-payment-recovery.service";
import { ProviderPaymentFinalizationService } from "@/features/checkout/backend/payment/provider-payment-finalization.service";
import { LatePaymentRecoveryRepository } from "@/features/checkout/backend/repositories/late-payment-recovery.repository";
import { PaymentLifecycleRepository } from "@/features/checkout/backend/repositories/payment-lifecycle.repository";
import {
  TableAssignmentUnavailableError,
  type WorkspaceTableAssignmentService,
} from "@/features/checkout/backend/reservation/workspace-table-assignment.service";
import { WorkspaceTableAssignmentServiceMock } from "@/features/checkout/backend/reservation/workspace-table-assignment.service.mock";
import {
  type CheckoutAttemptId,
  type CheckoutSessionId,
  checkoutAttemptIdSchema,
  checkoutSessionIdSchema,
  type PaymentAttemptId,
  paymentAttemptIdSchema,
  promoteCheckoutAttemptToSessionId,
} from "@/features/checkout/checkout-identifiers";
import { workspaceProductMonitorOptionTableTags } from "@/features/checkout/product-catalog";
import { getTableReservationQuote } from "@/features/checkout/reservation-quote-table";
import { checkoutDetailsSchema } from "@/features/checkout/schemas/checkout-details";
import { getTableCheckoutDetails } from "@/features/checkout/schemas/checkout-details-table";
import { orderIdSchema } from "@/features/order";
import { EntryPackUnavailableError } from "@/features/passes/backend/entry-pack-redemption";
import { OpenSpaceTableMoves } from "@/features/team-table/backend/open-space-table-moves";
import { TeamTableHoldClaims } from "@/features/team-table/backend/team-table-hold-claims";
import {
  QueueMessageSendError,
  QueuePublisher,
} from "@/shared/backend/queue/queue-publisher";
import { TestSealedStateKeys } from "@/shared/testing/sealed-state-keys.test-utils";
import {
  captureDatabaseQueryRowsWithExit,
  expectScalarDatabaseQueryAnnotations,
} from "@/shared/testing/workspace-database-query-log.test-utils";
import {
  syntheticDotyposCustomerId,
  workspaceFixtures,
} from "@/shared/testing/workspace-fixtures.test-utils";
import {
  holdPostgresTransaction,
  waitForAdvisoryLockWaiter,
} from "@/shared/testing/workspace-postgres-lock-waiters.test-utils";
import {
  connectWorkspacePostgresTestDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { withInstantSleeps } from "@/shared/testing/workspace-test-clock.test-utils";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import {
  type WorkspaceReservationId,
  workspaceReservationIdSchema,
} from "../persistence-contracts";
import { standaloneReservationOrderId } from "../reservation-order-id.test-utils";
import { AdvisoryAvailabilityInventory } from "./availability-inventory";
import { agentSelectionKeySchema, type BookingAgent } from "./booking-agent";
import { coworkCardPayments } from "./cowork-card-payments.test-utils";
import { GoogleCalendarWorkspaceLimitationsService } from "./google-calendar-workspace-limitations.service";
import {
  type ReservationHold,
  ReservationHolds,
} from "./reservation-holds.service";
import {
  type AvailabilityReservation,
  WorkspaceAvailabilityService,
  WorkspaceTableUnavailableError,
} from "./workspace-availability.service";
import {
  type IWorkspaceReservationRepository,
  WorkspaceReservationRepository,
  WorkspaceReservationStateError,
} from "./workspace-reservation.repository";

const postgresDatabase = await connectWorkspacePostgresTestDatabase();

type HoldRequest = Parameters<
  (typeof ReservationHolds)["Service"]["holdForAttempt"]
>[0];

const meetingRoom = (date: string) => ({
  kind: "meeting-room",
  reservationDate: date,
  startsAt: `${date}T08:00:00Z`,
  endsAt: `${date}T09:00:00Z`,
  duration: { unit: "hour", amount: 1 },
});
/** Normalized already: the form only takes office days of the next month. */
const office = (date: string, seats: number) =>
  Schema.decodeUnknownSync(normalizedOfficeReservationOrderSchema)({
    kind: "office",
    startsOn: date,
    endsOn: date,
    seats,
    name: "Ada Lovelace",
    email: testEmailAddress("ada"),
    phone: "+420777777777",
  });
const teamTable = (date: string, seats: number) => ({
  kind: "table",
  seats,
  startsAt: `${date}T09:00:00Z`,
  endsAt: `${date}T09:15:00Z`,
});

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

/** The same visit with coffee: another selection, so another attempt key. */
const reservationWithCoffee = Schema.decodeUnknownSync(
  reservationOrderIssuanceSchema("CZ")
)({ ...reservation, coffee: true });

/** What a visit changes about the cowork reservation above. */
type VisitSelection =
  | {
      readonly date?: string;
      readonly entryTier?: string;
      readonly stay?: string;
    }
  | (ReturnType<typeof meetingRoom> & { readonly earlySetup?: boolean })
  | ReturnType<typeof teamTable>;

const decodeOrder = (selection: VisitSelection) =>
  Schema.decodeUnknownSync(reservationOrderIssuanceSchema("CZ"))({
    ...reservation,
    ...selection,
  });

const anotherDay = decodeOrder({ date: "2099-06-12" });

/** One visit of each kind, the same one changed, and one at another time. */
const visits = {
  cowork: {
    visit: reservation,
    edited: reservationWithCoffee,
    elsewhen: anotherDay,
  },
  "meeting-room": {
    visit: decodeOrder(meetingRoom("2099-06-10")),
    edited: decodeOrder({ ...meetingRoom("2099-06-10"), earlySetup: true }),
    elsewhen: decodeOrder(meetingRoom("2099-06-12")),
  },
  office: {
    visit: office("2099-06-10", 2),
    edited: office("2099-06-10", 3),
    elsewhen: office("2099-06-15", 2),
  },
  table: {
    visit: decodeOrder(teamTable("2099-06-10", 4)),
    edited: decodeOrder(teamTable("2099-06-10", 3)),
    elsewhen: decodeOrder(teamTable("2099-06-12", 4)),
  },
};

const checkoutDetailsOf = (visit: HoldRequest["reservation"]) =>
  Schema.decodeUnknownSync(checkoutDetailsSchema)({
    locale: "en-US",
    reservation: visit,
    payment: {
      expectedPrice: { value: 29_000, exponent: 2, currency: "CZK" },
      undiscountedPrice: { value: 29_000, exponent: 2, currency: "CZK" },
      discounts: [],
      // The other kinds' details list items where cowork's have a summary.
      items: [],
      summary: {
        sections: [],
        total: { value: 29_000, exponent: 2, currency: "CZK" },
      },
    },
    legal: {},
  });

const checkoutDetails = checkoutDetailsOf(reservation);

const dotyposUnavailable = (operation: string) =>
  new DotyposUnavailable({ operation, reason: "server" });

/**
 * A created hold carries the deadline its reservation stores, to the
 * millisecond a Pay state signs; Postgres keeps only microseconds of it.
 */
const expectStoredHoldDeadline = (
  hold: ReservationHold,
  reservation:
    | { readonly reservationHoldExpiresAt: Temporal.Instant | null }
    | undefined
) => {
  if (hold.kind !== "created") throw new Error("Expected a created hold");
  expect(hold.reservationHoldExpiresAt.epochMilliseconds).toBe(
    reservation?.reservationHoldExpiresAt?.epochMilliseconds ?? Number.NaN
  );
};

describe.skipIf(!postgresDatabase)(
  "ReservationHolds.holdForAttempt on Postgres",
  () => {
    const postgres = requireTestDatabase(postgresDatabase);
    const authors: CustomerAccountId[] = [];

    afterEach(async () => {
      if (authors.length === 0) return;
      const authored = postgres.db
        .select({ id: workspaceReservations.id })
        .from(workspaceReservations)
        .where(inArray(workspaceReservations.authorAccountId, authors));
      await postgres.db
        .delete(latePaymentRecoveries)
        .where(inArray(latePaymentRecoveries.workspaceReservationId, authored))
        .pipe(Effect.runPromise);
      await postgres.db
        .delete(workspaceReservations)
        .where(inArray(workspaceReservations.authorAccountId, authors))
        .pipe(Effect.runPromise);
      authors.length = 0;
    });

    const newAuthor = async () => {
      const author = await workspaceFixtures(postgres.db)
        .customerAccount()
        .pipe(Effect.runPromise);
      authors.push(author);
      return author;
    };

    const newSessionId = () =>
      checkoutSessionIdSchema.make(`session-${crypto.randomUUID()}`);
    const newAttemptId = () =>
      checkoutAttemptIdSchema.make(`attempt-${crypto.randomUUID()}`);

    /**
     * Dotypos behind its service mock: each created hold gets a fresh id,
     * is listed at its time until it is cancelled, and reads as `NEW` until a
     * test says otherwise.
     */
    const makeDotypos = () => {
      const createdHolds: DotyposReservationId[] = [];
      const records: DotyposReservation[] = [];
      const createReservation: Mock<
        DotyposService["Service"]["createReservation"]
      > = mock((input) =>
        Effect.sync(() => {
          const id = DotyposReservationIdSchema.make(
            `dotypos-hold-${crypto.randomUUID()}`
          );
          createdHolds.push(id);
          const record = dotyposCreatedReservationFixture(id, input);
          records.push(record);
          return record;
        })
      );
      const cancelReservation: Mock<
        DotyposService["Service"]["cancelReservation"]
      > = mock((_id: DotyposReservationId) => Effect.void);
      const getReservationStatus: Mock<
        DotyposService["Service"]["getReservationStatus"]
      > = mock((_id: DotyposReservationId) =>
        Effect.succeed<DotyposReservationStatus>("NEW")
      );
      return {
        createdHolds,
        createReservation,
        cancelReservation,
        getReservationStatus,
        getReservationWithoutCustomer: (id: DotyposReservationId) =>
          Effect.sync(() =>
            requireValue(
              records.find((record) => record.id === id),
              "Dotypos hold"
            )
          ),
        listActiveReservationsOverlapping: () =>
          Effect.sync(() =>
            records.filter(
              ({ id }) =>
                !cancelReservation.mock.calls.some(
                  ([cancelled]) => cancelled === id
                )
            )
          ),
      };
    };
    type Dotypos = ReturnType<typeof makeDotypos>;

    const makeHolds = (
      options: {
        readonly dotypos?: Dotypos;
        readonly providerReads?: Pick<
          DotyposService["Service"],
          "listActiveReservationsOverlapping" | "getReservationWithoutCustomer"
        > &
          Partial<Pick<DotyposService["Service"], "listReservations">>;
        readonly conditionalCancel?: DotyposService["Service"]["setReservationStatusIfMatches"];
        readonly teamPlan?: WorkspaceAvailabilityService["Service"]["getLiveTeamTablePlan"];
        readonly ensureAvailable?: Mock<
          WorkspaceAvailabilityService["Service"]["ensureAvailable"]
        >;
        /** Wraps the Postgres repository the module reads and writes. */
        readonly observeReservations?: (
          reservations: IWorkspaceReservationRepository
        ) => IWorkspaceReservationRepository;
      } = {}
    ) => {
      const dotypos = options.dotypos ?? makeDotypos();
      const ensureAvailable: Mock<
        WorkspaceAvailabilityService["Service"]["ensureAvailable"]
      > = options.ensureAvailable ?? mock(() => Effect.void);
      const assignTableId: Mock<
        WorkspaceTableAssignmentService["Service"]["assignTableId"]
      > = mock(() => Effect.succeed(DotyposTableIdSchema.make("table-id")));
      const analytics = recordCheckoutAnalytics();
      const { observeReservations } = options;
      const reservations = WorkspaceReservationRepository.Default.pipe(
        Layer.provide(postgres.layer)
      );
      const enqueueCleanup: Mock<
        ReservationHoldCleanupScheduleService["Service"]["enqueueCleanup"]
      > = mock(() => Effect.void);
      const provider = Layer.mock(DotyposService, {
        createReservation: dotypos.createReservation,
        listActiveReservationsOverlapping:
          dotypos.listActiveReservationsOverlapping,
        ...holdReleaseDotypos(dotypos),
        ...options.providerReads,
        ...(options.conditionalCancel && {
          setReservationStatusIfMatches: options.conditionalCancel,
        }),
      });
      const layer = ReservationHolds.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            WorkspaceDatabaseAdvisoryLock.makeLayer(postgres.databasePool),
            observeReservations
              ? Layer.effect(
                  WorkspaceReservationRepository,
                  Effect.map(
                    WorkspaceReservationRepository,
                    observeReservations
                  )
                ).pipe(Layer.provide(reservations))
              : reservations,
            Layer.mock(WorkspaceAvailabilityService, {
              ensureAvailable,
              ...(options.teamPlan && {
                getLiveTeamTablePlan: options.teamPlan,
              }),
            }),
            Layer.mock(OpenSpaceTableMoves, {
              repackInCapacitySection: () => Effect.succeed(true),
            }),
            provider,
            TeamTableHoldClaims.Default.pipe(
              Layer.provide(Layer.merge(postgres.layer, provider))
            ),
            WorkspaceTableAssignmentServiceMock({
              assignTableId,
            }),
            Layer.mock(ReservationHoldCleanupScheduleService, {
              enqueueCleanup,
            }),
            analytics.layer,
            TestSealedStateKeys
          )
        )
      );
      const hold = (request: HoldRequest) =>
        ReservationHolds.pipe(
          Effect.flatMap((holds) => holds.holdForAttempt(request)),
          Effect.provide(layer)
        );
      return {
        dotypos,
        ensureAvailable,
        assignTableId,
        enqueueCleanup,
        /** The `reservation started` events captured, by reservation id. */
        reservationsStarted: () =>
          analytics.messages
            .filter(({ event }) => event === "reservation started")
            .map(({ distinctId }) => distinctId),
        hold,
        reconcile: (now: Temporal.Instant) =>
          reconcileTeamTableHolds({ now, limit: 10 }).pipe(
            Effect.provide(TeamTableHoldClaims.Default),
            Effect.provide(
              Layer.mergeAll(
                postgres.layer,
                provider,
                reservations,
                WorkspaceDatabaseAdvisoryLock.makeLayer(postgres.databasePool)
              )
            ),
            Effect.runPromise
          ),
        holdForAttempt: (request: HoldRequest) =>
          hold(request).pipe(Effect.runPromise),
        /** The failure `holdForAttempt` ends with. */
        holdFailure: (request: HoldRequest) =>
          hold(request).pipe(Effect.flip, Effect.runPromise),
      };
    };

    /**
     * Holds for two requests of one attempt that race. Both pass the
     * availability check before either drafts, so both resume the same
     * draft, and neither claims its hold creation until both have it. The
     * winner's Dotypos write waits until the loser's claim has failed, and
     * the loser sees the outcome of its claim only once the winner has
     * attached or released the hold, so its first look at the reservation
     * finds it settled.
     */
    const makeRacingHolds = (dotypos = makeDotypos()) => {
      const countdown = (latch: Latch.Latch, ref: Ref.Ref<number>) =>
        Ref.updateAndGet(ref, (count) => count + 1).pipe(
          Effect.flatMap((count) => (count >= 2 ? latch.open : Effect.void))
        );
      const bothChecked = Effect.runSync(Latch.make());
      const checked = Effect.runSync(Ref.make(0));
      const bothDrafted = Effect.runSync(Latch.make());
      const drafted = Effect.runSync(Ref.make(0));
      const bothClaimed = Effect.runSync(Latch.make());
      const claimed = Effect.runSync(Ref.make(0));
      const settled = Effect.runSync(Latch.make());

      const ensureAvailable = mock(() =>
        countdown(bothChecked, checked).pipe(Effect.andThen(bothChecked.await))
      );
      const createHold = requireValue(
        dotypos.createReservation.getMockImplementation(),
        "createReservation mock"
      );
      dotypos.createReservation.mockImplementation((input) =>
        bothClaimed.await.pipe(Effect.andThen(createHold(input)))
      );
      return makeHolds({
        dotypos,
        ensureAvailable,
        observeReservations: (reservations) => ({
          ...reservations,
          claimHoldCreation: (id) =>
            countdown(bothDrafted, drafted).pipe(
              Effect.andThen(bothDrafted.await),
              Effect.andThen(reservations.claimHoldCreation(id)),
              Effect.tap(() => countdown(bothClaimed, claimed)),
              Effect.tap((claimedAt) =>
                claimedAt ? Effect.void : settled.await
              )
            ),
          attachHold: (input) =>
            reservations.attachHold(input).pipe(Effect.ensuring(settled.open)),
          releaseHoldCreation: (input) =>
            reservations
              .releaseHoldCreation(input)
              .pipe(Effect.ensuring(settled.open)),
        }),
      });
    };

    /** Runs two requests at once; each outcome as a `Result`. */
    const race = (
      holds: ReturnType<typeof makeHolds>,
      request: HoldRequest,
      rival: HoldRequest = request
    ) =>
      Effect.all(
        [request, rival].map((racing) =>
          holds.hold(racing).pipe(Effect.result)
        ),
        { concurrency: "unbounded" }
      ).pipe(Effect.runPromise);

    const holdRequest = (input: {
      readonly author: CustomerAccountId;
      readonly sessionId?: CheckoutSessionId;
      readonly attemptId?: CheckoutAttemptId;
      readonly customer?: HoldRequest["booking"]["customer"];
      readonly locale?: HoldRequest["booking"]["locale"];
      readonly bookedAt?: Temporal.Instant;
      readonly agent?: BookingAgent["Service"];
      readonly reservation?: HoldRequest["reservation"];
      /** The website's form can ask its customer; no other caller can. */
      readonly ownBookingChoice?: OwnBookingChoice;
    }): HoldRequest => ({
      checkout: {
        sessionId: input.sessionId ?? newSessionId(),
        attemptId: input.attemptId ?? newAttemptId(),
        ...(input.ownBookingChoice && {
          ownBookingChoice: input.ownBookingChoice,
        }),
      },
      reservation: input.reservation ?? reservation,
      booking: {
        author: input.author,
        customer: input.customer ?? syntheticDotyposCustomerId(),
        locale: input.locale ?? "en-US",
        purpose: "personal",
        bookedAt: input.bookedAt ?? Temporal.Now.instant(),
        ...(input.agent && { agent: input.agent }),
      },
      checkoutDetails: input.reservation
        ? checkoutDetailsOf(input.reservation)
        : checkoutDetails,
    });

    test.each(["retry", "expiry", "hidden receipt", "attach failure"] as const)(
      "settles a lost Team Table POST without reposting (%s)",
      async (outcome) => {
        const author = await newAuthor();
        const dotypos = makeDotypos();
        const providerId = DotyposReservationIdSchema.make(
          "uncertain-team-hold"
        );
        const tableId = DotyposTableIdSchema.make("exact-team-table");
        const selection = {
          kind: "table",
          seats: 4,
          startsAt: "2099-06-10T09:00:00Z",
          endsAt: "2099-06-10T09:15:00Z",
        } as const;
        type ProviderHold = ReturnType<typeof dotyposHoldFixture>;
        const records: ProviderHold[] = [];
        let visible = false;
        dotypos.createReservation.mockImplementation((input) =>
          Effect.gen(function* () {
            expect(input).toMatchObject({
              tableId,
              seats: 4,
              singleAttempt: true,
            });
            const claims = yield* postgres.db
              .select()
              .from(teamTableHoldClaims)
              .where(eq(teamTableHoldClaims.tableId, tableId));
            expect(claims).toHaveLength(1);
            records.push({
              ...dotyposHoldFixture(providerId),
              _tableId: input.tableId,
              _customerId: input.customerId,
              seats: String(input.seats),
              startDate: input.startDate.toISOString(),
              endDate: input.endDate.toISOString(),
              note: input.note,
            });
            return yield* new DotyposUncertain({
              operation: "createReservation",
              request: "reservation.create",
              reason: "transport",
              message: "Synthetic lost reply",
            });
          })
        );
        const conditionalCancel = mock(() =>
          Effect.sync(() => ({
            ...requireValue(records[0], "posted hold"),
            status: "CANCELLED" as const,
          }))
        );
        const holds = makeHolds({
          dotypos,
          conditionalCancel,
          ...(outcome === "attach failure" && {
            observeReservations: (repository) => ({
              ...repository,
              attachHold: ({ id }) =>
                Effect.fail(
                  new WorkspaceReservationStateError({
                    operation: "attachHold",
                    reservationId: id,
                    message: "Synthetic attachment conflict",
                  })
                ),
            }),
          }),
          providerReads: {
            listActiveReservationsOverlapping: () =>
              Effect.sync(() => (visible ? records : [])),
            getReservationWithoutCustomer: () =>
              Effect.sync(() => requireValue(records[0], "posted hold")),
          },
        });
        const ordered = Schema.decodeUnknownSync(
          reservationOrderIssuanceSchema("CZ")
        )({ ...reservation, ...selection });
        if (ordered.kind !== "table")
          throw new Error("Expected a Team Table order");
        const quote = await getTableReservationQuote(ordered).pipe(
          Effect.runPromise
        );
        const request: HoldRequest = {
          ...holdRequest({ author }),
          reservation: ordered,
          checkoutDetails: getTableCheckoutDetails({
            locale: "en-US",
            reservation: ordered,
            quote,
            legalEvidence: {},
          }),
          teamTableCapacity: { assignTableId: Effect.succeed(tableId) },
        };
        expect((await holds.holdFailure(request))._tag).toBe(
          "DotyposUncertain"
        );
        expect((await rowsOf(author))[0]?.reservationState).toBe(
          "creating_hold"
        );
        const date = Temporal.PlainDate.from("2099-06-10");
        const capacity = await WorkspaceReservationRepository.pipe(
          Effect.flatMap((repository) =>
            repository.selectLocalTableCapacity({ first: date, last: date })
          ),
          Effect.provide(
            WorkspaceReservationRepository.Default.pipe(
              Layer.provide(postgres.layer)
            )
          ),
          Effect.runPromise
        );
        expect(capacity).toContainEqual(
          expect.objectContaining({ tableId, seats: 4, exclusive: true })
        );
        visible = outcome !== "hidden receipt";
        if (outcome === "expiry" || outcome === "hidden receipt") {
          await holds.reconcile(Temporal.Now.instant().add({ hours: 1 }));
          expect((await rowsOf(author))[0]?.reservationState).toBe(
            outcome === "expiry" ? "cancelled" : "hold_expired"
          );
          expect(conditionalCancel).toHaveBeenCalledTimes(
            outcome === "expiry" ? 1 : 0
          );
          expect((await holds.holdFailure(request))._tag).toBe(
            "CheckoutAttemptUnavailableError"
          );
          expect(dotypos.createReservation).toHaveBeenCalledTimes(1);
          return;
        }
        if (outcome === "attach failure") {
          expect((await holds.holdFailure(request))._tag).toBe(
            "WorkspaceReservationStateError"
          );
          expect(conditionalCancel).toHaveBeenCalledTimes(1);
          expect((await rowsOf(author))[0]?.reservationState).toBe("cancelled");
          expect((await holds.holdFailure(request))._tag).toBe(
            "CheckoutAttemptUnavailableError"
          );
          expect(dotypos.createReservation).toHaveBeenCalledTimes(1);
          return;
        }
        const recovered = await holds.holdForAttempt(request);
        expect(recovered).toMatchObject({
          kind: "reused",
          reservation: { dotyposReservationId: providerId },
        });
        expect(dotypos.createReservation).toHaveBeenCalledTimes(1);
      }
    );

    test.each(["original", "rotated", "rotated back to original"] as const)(
      "protects the superseded Team Table in the %s session until the replacement is available under lock",
      async (session) => {
        const rotates = session !== "original";
        const originalDate =
          session === "rotated back to original" ? "2099-06-11" : "2099-06-09";
        const author = await newAuthor();
        const sourceAuthor = await newAuthor();
        const sourceOrder = await Effect.runPromise(
          workspaceFixtures(postgres.db).reservation({
            stage: { reservation: "held" },
            overrides: { authorAccountId: sourceAuthor },
          })
        );
        const dotypos = makeDotypos();
        const tableId = DotyposTableIdSchema.make("own-table");
        const move = {
          reservationId: sourceOrder.id,
          sourceReservationId: requireValue(
            (await rowOf(sourceOrder.id))?.dotyposReservationId,
            "source provider hold"
          ),
          status: "NEW" as const,
          serviceDate: plainDateStringSchema.make("2099-06-11"),
          startsAt: Temporal.Instant.from("2099-06-11T00:00:00Z"),
          endsAt: Temporal.Instant.from("2099-06-11T15:00:00Z"),
          targetTableId: DotyposTableIdSchema.make("open-space-destination"),
        };
        const records = new Map<
          DotyposReservationId,
          ReturnType<typeof dotyposHoldFixture>
        >();
        let oldProviderId: DotyposReservationId | undefined;
        let lookahead = false;
        let replacementAvailable = true;
        dotypos.createReservation.mockImplementation((input) =>
          Effect.sync(() => {
            const id = DotyposReservationIdSchema.make(`table-${records.size}`);
            const record = {
              ...dotyposHoldFixture(id),
              _tableId: input.tableId,
              _customerId: input.customerId,
              startDate: input.startDate.toISOString(),
              endDate: input.endDate.toISOString(),
              seats: String(input.seats),
              note: input.note,
            };
            records.set(id, record);
            return record;
          })
        );
        dotypos.cancelReservation.mockImplementation((id) =>
          Effect.sync(() => {
            const current = records.get(id);
            if (current) records.set(id, { ...current, status: "CANCELLED" });
          })
        );
        const holds = makeHolds({
          dotypos,
          providerReads: {
            listActiveReservationsOverlapping: () =>
              Effect.sync(() =>
                [...records.values()].filter(
                  (record) => record.status === "NEW"
                )
              ),
            getReservationWithoutCustomer: (id) =>
              Effect.sync(() => requireValue(records.get(id), "provider hold")),
          },
          teamPlan: (_reservation, exactTable, options) =>
            Effect.sync(() => {
              if (!oldProviderId || exactTable) return { tableId, moves: [] };
              if (!replacementAvailable) return undefined;
              if (records.get(oldProviderId)?.status === "CANCELLED") {
                return { tableId, moves: [move] };
              }
              if (!options?.displacedHoldIds?.includes(oldProviderId))
                return undefined;
              lookahead = true;
              return { tableId, moves: [move] };
            }),
        });
        const base = holdRequest({ author });
        const tableRequest = async (date: string) => {
          const ordered = Schema.decodeUnknownSync(
            reservationOrderIssuanceSchema("CZ")
          )({
            ...reservation,
            kind: "table",
            seats: 4,
            startsAt: `${date}T09:00:00Z`,
            endsAt: `${date}T09:15:00Z`,
          });
          if (ordered.kind !== "table")
            throw new Error("Expected a Team Table");
          const quote = await Effect.runPromise(
            getTableReservationQuote(ordered)
          );
          return {
            ...base,
            checkout: rotates
              ? base.checkout
              : { ...base.checkout, attemptId: newAttemptId() },
            reservation: ordered,
            checkoutDetails: getTableCheckoutDetails({
              locale: "en-US",
              reservation: ordered,
              quote,
              legalEvidence: {},
            }),
          } satisfies HoldRequest;
        };
        let originalOrderId: string | undefined;
        if (rotates) {
          await holds.holdForAttempt({
            ...(await tableRequest(originalDate)),
            teamTableCapacity: {
              assignTableId: Effect.succeed(
                DotyposTableIdSchema.make("original-payment-table")
              ),
            },
          });
          originalOrderId = requireValue((await rowsOf(author))[0]).id;
          await setPaymentState(originalOrderId, "pending");
        }
        const previous = await holds.holdForAttempt({
          ...(await tableRequest("2099-06-10")),
          recheckTeamTableAuthority: Effect.void,
        });
        if (rotates) {
          expect(previous).toMatchObject({
            kind: "created",
            checkoutSessionId: promoteCheckoutAttemptToSessionId(
              base.checkout.attemptId
            ),
          });
        }
        if (previous.kind !== "created") throw new Error("Expected a new hold");
        oldProviderId = requireValue(
          (await rowOf(previous.reservationId))?.dotyposReservationId,
          "prior provider hold"
        );
        const original = {
          reservationState: "held",
          paymentState: "pending",
        };
        if (originalOrderId && session === "rotated back to original") {
          // Only an original whose payment ended makes room for the same
          // selection again.
          original.reservationState = "cancelled";
          original.paymentState = "failed";
          await postgres.pool.query(
            `update workspace_reservations
                set payment_state = 'failed', reservation_state = 'cancelled',
                    reservation_cancelled_at = now()
              where id = $1`,
            [originalOrderId]
          );
        }
        const replacement = {
          ...(await tableRequest("2099-06-11")),
          recheckTeamTableAuthority: Effect.all({
            author: holdsCustomerAccountSection(author),
            sourceAuthor: holdsCustomerAccountSection(sourceAuthor),
          }).pipe(
            Effect.tap((held) =>
              Effect.sync(() =>
                expect(held).toEqual({ author: true, sourceAuthor: true })
              )
            ),
            Effect.asVoid
          ),
        };
        replacementAvailable = false;
        expect(
          (
            await holds.holdFailure({
              ...replacement,
              recheckTeamTableAuthority: Effect.void,
            })
          )._tag
        ).toBe("WorkspaceTableUnavailableError");
        expect(dotypos.cancelReservation).not.toHaveBeenCalled();
        expect(await rowOf(previous.reservationId)).toMatchObject({
          reservationState: "held",
          dotyposReservationId: oldProviderId,
        });
        expect(records.get(oldProviderId)?.status).toBe("NEW");

        replacementAvailable = true;
        const key = ["reservation-capacity", "2099-06-10"] as const;
        const blocked = await holdPostgresTransaction(
          postgres.pool,
          "select pg_advisory_xact_lock(hashtext($1), hashtext($2))",
          key
        );
        const waiting = holds.holdFailure(replacement);
        try {
          await waitForAdvisoryLockWaiter(postgres.pool, key);
          expect(lookahead).toBe(true);
          expect(dotypos.cancelReservation).not.toHaveBeenCalled();
          replacementAvailable = false;
        } finally {
          await blocked.commit();
        }
        expect((await waiting)._tag).toBe("WorkspaceTableUnavailableError");
        expect(dotypos.cancelReservation).not.toHaveBeenCalled();
        expect(await rowOf(previous.reservationId)).toMatchObject({
          reservationState: "held",
          dotyposReservationId: oldProviderId,
        });

        replacementAvailable = true;
        expect(await holds.holdForAttempt(replacement)).toMatchObject({
          kind: "created",
        });
        expect(dotypos.cancelReservation).toHaveBeenCalledTimes(1);
        expect(dotypos.cancelReservation).toHaveBeenCalledWith(oldProviderId);
        const rows = await rowsOf(author);
        expect(
          rows
            .filter(({ id }) => id !== originalOrderId)
            .map((row) => row.reservationState)
        ).toEqual(["cancelled", "held"]);
        if (originalOrderId) {
          expect(await rowOf(originalOrderId)).toMatchObject(original);
        }
      }
    );

    const rowsOf = (author: CustomerAccountId) =>
      postgres.db
        .select()
        .from(workspaceReservations)
        .where(eq(workspaceReservations.authorAccountId, author))
        .orderBy(asc(workspaceReservations.createdAt))
        .pipe(Effect.runPromise);

    const rowOf = async (id: string) => {
      const [row] = await postgres.db
        .select()
        .from(workspaceReservations)
        .where(
          eq(workspaceReservations.id, workspaceReservationIdSchema.make(id))
        )
        .pipe(Effect.runPromise);
      return row;
    };

    const setPaymentState = (id: string, paymentState: "pending" | "paid") =>
      postgres.pool.query(
        `update workspace_reservations
            set payment_state = $2,
                paid_at = case when $2 = 'paid' then now() end
          where id = $1`,
        [id, paymentState]
      );

    /**
     * Ends the order's payment as `ended`, then records money that arrived on
     * it afterwards, as the bank's late notification does.
     */
    const receiveLatePayment = async (
      id: WorkspaceReservationId,
      ended: "failed" | "expired"
    ) => {
      const attemptId = paymentAttemptIdSchema.make(
        `attempt-${crypto.randomUUID()}`
      );
      const { dotyposReservationId } = requireValue(await rowOf(id));
      await postgres.db
        .insert(paymentAttempts)
        .values({
          id: attemptId,
          workspaceReservationId: id,
          orderId: standaloneReservationOrderId(id),
          provider: "nexi",
          providerOrderId: `order-${crypto.randomUUID()}`,
          state: ended,
          failureCode: `nexi_payment_${ended}`,
          amountValue: 29_000,
          amountExponent: 2,
          currency: "CZK",
        })
        .pipe(Effect.runPromise);
      await postgres.db
        .update(workspaceReservations)
        .set({ activePaymentAttemptId: attemptId, paymentState: ended })
        .where(eq(workspaceReservations.id, id))
        .pipe(Effect.runPromise);
      await postgres.db
        .insert(latePaymentRecoveries)
        .values({
          paymentAttemptId: attemptId,
          workspaceReservationId: id,
          state: "pending",
          originalDotyposReservationId: requireValue(dotyposReservationId),
          verifiedPaidAt: Temporal.Now.instant(),
        })
        .pipe(Effect.runPromise);
      return attemptId;
    };

    const agentOf = (clientId: string, selection: string) => ({
      clientId: customerAgentClientIdSchema.make(clientId),
      selectionKey: agentSelectionKeySchema.make(
        `${selection}-${crypto.randomUUID()}`
      ),
    });

    /** The attempt key the module stores for `request`'s attempt. */
    const storedAttemptKey = (request: HoldRequest) =>
      deriveCheckoutAttemptKeys({
        checkoutSessionId: request.checkout.sessionId,
        checkoutAttemptId: request.checkout.attemptId,
        reservation: request.reservation,
      }).pipe(
        Effect.map((keys) => keys.current),
        Effect.provide(TestSealedStateKeys),
        Effect.runSync
      );

    /**
     * Makes the database refuse every reservation update matching the
     * trigger condition `when`, as a failed write would, until `drop` runs.
     */
    const refuseUpdates = async (when: string) => {
      const name = `refuse_update_${crypto.randomUUID().replaceAll("-", "")}`;
      await postgres.pool.query(
        `create function ${name}() returns trigger language plpgsql as $$
         begin
           raise exception 'reservation update refused by the test';
         end;
         $$`
      );
      await postgres.pool.query(
        `create trigger ${name}
           before update on workspace_reservations
           for each row
           when (${when})
           execute function ${name}()`
      );
      return {
        drop: async () => {
          await postgres.pool.query(
            `drop trigger ${name} on workspace_reservations`
          );
          await postgres.pool.query(`drop function ${name}()`);
        },
      };
    };

    /**
     * Makes the database refuse to attach the Dotypos hold `dotyposId` to
     * its reservation until `drop` runs.
     */
    const refuseAttaching = (dotyposId: DotyposReservationId) =>
      refuseUpdates(
        `new.reservation_state = 'held'
           and new.dotypos_reservation_id = '${dotyposId}'`
      );

    describe("for the site and native apps", () => {
      test("creates one held reservation with its Dotypos hold for a first attempt", async () => {
        const author = await newAuthor();
        const holds = makeHolds();
        const request = holdRequest({ author });
        const before = Temporal.Now.instant();

        const hold = await holds.holdForAttempt(request);
        const after = Temporal.Now.instant();

        const rows = await rowsOf(author);
        expect(rows).toHaveLength(1);
        const [row] = rows;
        expect(hold).toEqual({
          kind: "created",
          reservationId: requireValue(row).id,
          checkoutSessionId: request.checkout.sessionId,
          reservationHoldExpiresAt: expect.any(Temporal.Instant),
        });
        expectStoredHoldDeadline(hold, row);
        expect(row?.reservationState).toBe("held");
        expect(row?.paymentState).toBe("not_started");
        expect(row?.dotyposCustomerId).toBe(request.booking.customer);
        expect(row?.checkoutAttemptKey).toBe(storedAttemptKey(request));
        expect(holds.ensureAvailable).toHaveBeenCalledTimes(1);
        expect(holds.ensureAvailable).toHaveBeenCalledWith(
          expect.objectContaining({
            kind: "cowork",
            date: "2099-06-10",
            entryTier: "open-space",
          }),
          { allowPassDayMove: true }
        );
        expect(holds.dotypos.createReservation).toHaveBeenCalledTimes(1);
        expect(holds.dotypos.createReservation.mock.calls[0]).toEqual([
          expect.objectContaining({
            customerId: request.booking.customer,
            status: "NEW",
          }),
        ]);
        expect(row?.dotyposReservationId).toBe(
          requireValue(holds.dotypos.createdHolds[0])
        );
        // A site hold lasts one Pay-state lifetime from when it's created.
        const expiresAt = requireValue(
          requireValue(row).reservationHoldExpiresAt
        ).epochMilliseconds;
        expect(expiresAt).toBeGreaterThanOrEqual(
          before.epochMilliseconds + payStateDefaultTtlMilliseconds
        );
        expect(expiresAt).toBeLessThanOrEqual(
          after.epochMilliseconds + payStateDefaultTtlMilliseconds
        );
        expect(holds.enqueueCleanup).toHaveBeenCalledTimes(1);
        const [cleanup] = requireValue(holds.enqueueCleanup.mock.calls[0]);
        expect(cleanup.orderId).toBe(requireValue(row).id);
        // Postgres keeps microseconds; the cleanup gets the instant as made.
        expect(cleanup.reservationHoldExpiresAt.epochMilliseconds).toBe(
          expiresAt
        );
      });

      test("annotates its query rows with the hold's ids and states, never its records", async () => {
        const author = await newAuthor();
        const holds = makeHolds();
        const request = holdRequest({ author });

        const { rows, exit } = await holds
          .hold(request)
          .pipe(captureDatabaseQueryRowsWithExit, Effect.runPromise);

        expect(exit._tag).toBe("Success");
        expectScalarDatabaseQueryAnnotations(rows);
        const [reservationRow] = await rowsOf(author);
        expect(rows).toContainEqual(
          expect.objectContaining({
            reservationId: requireValue(reservationRow).id,
            reservationState: expect.any(String),
            checkoutSessionKey: requireValue(reservationRow).checkoutSessionKey,
            checkoutAttemptKey: requireValue(reservationRow).checkoutAttemptKey,
            reservationKind: "cowork",
            discountCount: expect.any(Number),
            dotyposReservationId: holds.dotypos.createdHolds[0],
          })
        );
      });

      test("reuses the attempt's hold, refreshes its details and restores cleanup delivery", async () => {
        const author = await newAuthor();
        const holds = makeHolds();
        const request = holdRequest({ author });
        const created = await holds.holdForAttempt(request);

        const retry = await holds.holdForAttempt({
          ...request,
          booking: { ...request.booking, locale: "cs-CZ" },
        });

        const rows = await rowsOf(author);
        expect(rows).toHaveLength(1);
        expect(created.kind).toBe("created");
        expect(retry).toMatchObject({
          kind: "reused",
          reservation: { id: requireValue(rows[0]).id },
          checkoutSessionId: request.checkout.sessionId,
        });
        expect(retry).not.toHaveProperty("pricedFor");
        expect(rows[0]?.locale).toBe("cs-CZ");
        expect(holds.dotypos.createReservation).toHaveBeenCalledTimes(1);
        expect(holds.enqueueCleanup).toHaveBeenCalledTimes(2);
        const [initial] = requireValue(holds.enqueueCleanup.mock.calls[0]);
        const [replayed] = requireValue(holds.enqueueCleanup.mock.calls[1]);
        expect(replayed.orderId).toBe(initial.orderId);
        expect(replayed.reservationHoldExpiresAt.epochMilliseconds).toBe(
          initial.reservationHoldExpiresAt.epochMilliseconds
        );
      });

      test("creates one Dotypos hold when identical requests race for an attempt", async () => {
        const author = await newAuthor();
        const request = holdRequest({ author });
        const holds = makeRacingHolds();

        const outcomes = await race(holds, request);

        const rows = await rowsOf(author);
        expect(holds.dotypos.createReservation).toHaveBeenCalledTimes(1);
        expect(rows).toHaveLength(1);
        const results = outcomes.map(Result.getOrThrow);
        expect(rows[0]?.reservationState).toBe("held");
        expect(results.map(({ kind }) => kind).sort()).toEqual([
          "created",
          "reused",
        ]);
        expect(holds.enqueueCleanup).toHaveBeenCalledTimes(2);
        // The request that lost the claim prices the hold for the
        // customer the winner created it for.
        expect(results.find(({ kind }) => kind === "reused")).toMatchObject({
          reservation: { id: requireValue(rows[0]).id },
          pricedFor: request.booking.customer,
        });
      });

      // The booking re-quotes the hold for `pricedFor` only after this, so a
      // failed re-quote leaves the refreshed details and the captured start.
      test("refreshes the details and captures the start of the hold it reuses after losing the claim", async () => {
        const author = await newAuthor();
        const request = holdRequest({ author });
        const rival = {
          ...request,
          booking: { ...request.booking, locale: "cs-CZ" as const },
        };
        const holds = makeRacingHolds();

        const outcomes = await race(holds, request, rival);

        const results = outcomes.map(Result.getOrThrow);
        const loser = results.findIndex(({ kind }) => kind === "reused");
        expect(results[loser]).toHaveProperty(
          "pricedFor",
          request.booking.customer
        );
        const [row] = await rowsOf(author);
        expect(row?.locale).toBe([request, rival][loser]?.booking.locale);
        const reservationStartedId = PostHogDistinctId.make(
          requireValue(row).id
        );
        expect(holds.reservationsStarted()).toEqual([
          reservationStartedId,
          reservationStartedId,
        ]);
      });

      test("annotates the reused hold's query rows with its ids after losing the claim", async () => {
        const author = await newAuthor();
        const request = holdRequest({ author });
        const holds = makeRacingHolds();

        const { rows, exit } = await Effect.all(
          [holds.hold(request), holds.hold(request)],
          { concurrency: "unbounded" }
        ).pipe(captureDatabaseQueryRowsWithExit, Effect.runPromise);

        expect(exit._tag).toBe("Success");
        expectScalarDatabaseQueryAnnotations(rows);
        const [reservationRow] = await rowsOf(author);
        expect(rows).toContainEqual(
          expect.objectContaining({
            claimConflictReservationFound: true,
            reservationId: requireValue(reservationRow).id,
            reservationState: "held",
            dotyposReservationId: holds.dotypos.createdHolds[0],
          })
        );
      });

      test("fails without capturing a start when refreshing the hold it reuses after losing the claim fails", async () => {
        const author = await newAuthor();
        const request = holdRequest({ author });
        const holds = makeRacingHolds();
        // Only a reused hold's details refresh updates a held row.
        const refusal = await refuseUpdates(
          `old.author_account_id = '${author}'
             and old.reservation_state = 'held'
             and new.reservation_state = 'held'`
        );

        let outcomes: Awaited<ReturnType<typeof race>>;
        try {
          outcomes = await race(holds, request);
        } finally {
          await refusal.drop();
        }

        const [row] = await rowsOf(author);
        expect(row?.reservationState).toBe("held");
        expect(
          outcomes.map((outcome) =>
            Result.isSuccess(outcome) ? outcome.success : outcome.failure
          )
        ).toEqual(
          expect.arrayContaining([
            {
              kind: "created",
              reservationId: requireValue(row).id,
              checkoutSessionId: request.checkout.sessionId,
              reservationHoldExpiresAt: expect.any(Temporal.Instant),
            },
            expect.objectContaining({
              _tag: expect.stringMatching(/QueryError/),
            }),
          ])
        );
        expect(holds.dotypos.createReservation).toHaveBeenCalledTimes(1);
        expect(holds.dotypos.cancelReservation).not.toHaveBeenCalled();
        // Only the winner's start; the loser stopped at the refresh.
        expect(holds.reservationsStarted()).toEqual([
          PostHogDistinctId.make(requireValue(row).id),
        ]);
      });

      test("returns the draft with its claim released when Dotypos fails to create the hold", async () => {
        const author = await newAuthor();
        const dotypos = makeDotypos();
        const creationFailure = dotyposUnavailable("createReservation");
        dotypos.createReservation.mockImplementationOnce(() =>
          Effect.fail(creationFailure)
        );
        const holds = makeHolds({ dotypos });
        const request = holdRequest({ author });

        const failure = await holds.holdFailure(request);

        expect(failure).toBe(creationFailure);
        const [draft] = await rowsOf(author);
        expect(draft?.reservationState).toBe("draft");
        expect(draft?.dotyposReservationId).toBeNull();
        expect(dotypos.cancelReservation).not.toHaveBeenCalled();
        expect(holds.enqueueCleanup).not.toHaveBeenCalled();

        // The released claim lets the next try hold the same draft.
        const retry = await holds.holdForAttempt(request);
        const rows = await rowsOf(author);
        expect(rows).toHaveLength(1);
        expect(retry).toMatchObject({
          kind: "created",
          reservationId: requireValue(draft).id,
        });
        expect(rows[0]?.reservationState).toBe("held");
        expect(dotypos.createReservation).toHaveBeenCalledTimes(2);
      });

      test("releases an interrupted date-lock wait so the same attempt can be booked", async () => {
        const author = await newAuthor();
        const holds = makeHolds();
        const request = holdRequest({ author });
        if (request.reservation.kind !== "cowork")
          throw new Error("Expected cowork");
        const date = request.reservation.date;
        const key = ["reservation-capacity", date] as const;
        const held = await holdPostgresTransaction(
          postgres.pool,
          "select pg_advisory_xact_lock(hashtext($1), hashtext($2))",
          key
        );
        const waiting = Effect.runFork(holds.hold(request));
        let draftId: string | undefined;
        try {
          await waitForAdvisoryLockWaiter(postgres.pool, key);
          await Effect.runPromise(Fiber.interrupt(waiting));
          const [draft] = await rowsOf(author);
          expect(draft?.reservationState).toBe("draft");
          draftId = draft?.id;
          expect(holds.dotypos.createReservation).not.toHaveBeenCalled();
        } finally {
          await held.commit();
          await Effect.runPromise(Fiber.interrupt(waiting));
        }
        expect(await holds.holdForAttempt(request)).toMatchObject({
          kind: "created",
          reservationId: draftId,
        });
        expect(holds.dotypos.createReservation).toHaveBeenCalledTimes(1);
      });

      test.each(["day", "overnight"] as const)(
        "checks the bare desk before retrying a pack-funded workstation hold for a %s stay",
        async (stay) => {
          const author = await newAuthor();
          const passId = orderIdSchema.make(crypto.randomUUID());
          const reservedDesk = Schema.decodeUnknownSync(
            reservationOrderIssuanceSchema("CZ")
          )({
            ...reservation,
            date: "2099-06-30",
            entryTier: "reserved-desk",
            coffee: false,
            monitorOption: "2x27-qhd",
            stay,
          });
          if (reservedDesk.kind !== "cowork")
            throw new Error("Expected cowork");
          const cart = holdRequest({ author, reservation: reservedDesk });
          const request: HoldRequest = {
            ...cart,
            checkoutDetails: {
              ...cart.checkoutDetails,
              reservation: {
                kind: "cowork",
                date: reservedDesk.date,
                entryTier: "reserved-desk",
                monitorOption: "2x27-qhd",
                stay,
              },
            },
            entryPack: {
              passId,
              holderAccountId: author,
              tier: "reserved-desk",
              date: reservedDesk.date,
            },
          };
          await postgres.pool.query(
            `insert into orders
            (id, kind, dotypos_customer_id, payment_state, fulfillment_state, paid_at)
            values ($1, 'pass-purchase', 'fixture-buyer', 'paid', 'not_started', now())`,
            [passId]
          );
          try {
            await postgres.pool.query(
              `insert into pass_purchases
              (id, buyer_account_id, holder_account_id, product, tier, entry_count, status, valid_from, valid_until, quote, locale, created_at)
              values ($1, $2, $2, 'entry-pack', 'reserved-desk', 5, 'active', '2099-06-01', '2099-07-01', '{}', 'en-US', now())`,
              [passId, author]
            );
            let bareDeskAvailable = false;
            const makeTable = (
              id: string,
              monitorTags: readonly string[] = []
            ) =>
              Schema.decodeSync(DotyposTableSchema)({
                _cloudId: "1",
                id,
                display: true,
                enabled: true,
                seats: "1",
                name: `Table ${id}`,
                tags: ["cowork:reserved-desk", ...monitorTags],
              });
            const bareDesk = makeTable("9");
            const workstation = makeTable(
              "10",
              workspaceProductMonitorOptionTableTags["2x27-qhd"]
            );
            const pendingDay = {
              passId: orderIdSchema.make(crypto.randomUUID()),
              customerId: syntheticDotyposCustomerId(),
              serviceDate: reservedDesk.date,
              tableId: bareDesk.id,
              tier: "reserved-desk" as const,
              holdRequestedAt: null,
              holdAmbiguous: false,
              holdGeneration: null,
              providerReservationId: null,
            };
            const availability = WorkspaceAvailabilityService.Default.pipe(
              Layer.provide(
                Layer.merge(
                  unreleasedTeamTables,
                  CoworkPassesReleaseGate.fromDecision(false)
                )
              ),
              Layer.provide(AdvisoryAvailabilityInventory.Provider),
              Layer.provide(
                Layer.mergeAll(
                  Layer.mock(DotyposService, {
                    getTables: () => Effect.succeed([bareDesk, workstation]),
                    listActiveReservationsOverlapping: () => Effect.succeed([]),
                  }),
                  Layer.mock(GoogleCalendarWorkspaceLimitationsService, {
                    listLimitations: () => Effect.succeed([]),
                  }),
                  Layer.mock(WorkspaceReservationRepository, {
                    selectLocalTableCapacity: () => Effect.succeed([]),
                    selectTeamTableDotyposReservationIds: () =>
                      Effect.succeed([]),
                    selectPendingPassDayCapacity: () =>
                      Effect.sync(() =>
                        bareDeskAvailable ? [] : [pendingDay]
                      ),
                    selectExpiredHoldDotyposReservationIds: () =>
                      Effect.succeed([]),
                  })
                )
              )
            );
            const ensureAvailable = mock((candidate: AvailabilityReservation) =>
              Effect.flatMap(WorkspaceAvailabilityService, (service) =>
                service.ensureAvailable(candidate)
              ).pipe(Effect.provide(availability))
            );
            const dotypos = makeDotypos();
            const createFailed = dotyposUnavailable("createReservation");
            dotypos.createReservation.mockImplementationOnce(() =>
              Effect.fail(createFailed)
            );
            const holds = makeHolds({ dotypos, ensureAvailable });

            expect(await holds.holdFailure(request)).toBe(createFailed);
            expect(await rowsOf(author)).toMatchObject([
              { reservationState: "draft", dotyposReservationId: null },
            ]);

            bareDeskAvailable = true;
            expect(await holds.holdFailure(request)).toMatchObject({
              _tag: "EntryPackUnavailableError",
            });
            expect(await rowsOf(author)).toMatchObject([
              { reservationState: "draft", dotyposReservationId: null },
            ]);
            expect(dotypos.createReservation).toHaveBeenCalledTimes(1);
            expect(
              await postgres.pool.query(
                "select status from pass_entry_claims where pass_id = $1",
                [passId]
              )
            ).toMatchObject({ rows: [] });

            bareDeskAvailable = false;
            await holds.holdForAttempt(request);
            expect(
              await postgres.pool.query(
                "select status, date::text from pass_entry_claims where pass_id = $1",
                [passId]
              )
            ).toMatchObject({
              rows: [{ status: "reserved", date: "2099-06-30" }],
            });
          } finally {
            await postgres.pool.query(
              "delete from pass_entry_claims where pass_id = $1",
              [passId]
            );
            await postgres.pool.query(
              "delete from pass_purchases where id = $1",
              [passId]
            );
            await postgres.pool.query("delete from orders where id = $1", [
              passId,
            ]);
          }
        }
      );

      test("cancels the Dotypos hold and releases the claim when attaching it fails", async () => {
        const author = await newAuthor();
        const dotyposId = DotyposReservationIdSchema.make(
          `dotypos-hold-${crypto.randomUUID()}`
        );
        const dotypos = makeDotypos();
        dotypos.createReservation.mockImplementationOnce(() =>
          Effect.succeed(dotyposHoldFixture(dotyposId))
        );
        const holds = makeHolds({ dotypos });
        const refusal = await refuseAttaching(dotyposId);

        try {
          const failure = await holds.holdFailure(holdRequest({ author }));

          expect(failure).toMatchObject({
            _tag: expect.stringMatching(/QueryError/),
          });
        } finally {
          await refusal.drop();
        }
        const rows = await rowsOf(author);
        expect(rows).toHaveLength(1);
        expect(rows[0]?.reservationState).toBe("draft");
        expect(rows[0]?.dotyposReservationId).toBeNull();
        expect(dotypos.cancelReservation.mock.calls).toEqual([[dotyposId]]);
        expect(holds.enqueueCleanup).not.toHaveBeenCalled();
      });

      test("marks the hold for cancellation when attaching it and cancelling it both fail", async () => {
        const author = await newAuthor();
        const dotyposId = DotyposReservationIdSchema.make(
          `dotypos-hold-${crypto.randomUUID()}`
        );
        const cancellationFailure = dotyposUnavailable("cancelReservation");
        const dotypos = makeDotypos();
        dotypos.createReservation.mockImplementationOnce(() =>
          Effect.succeed(dotyposHoldFixture(dotyposId))
        );
        dotypos.cancelReservation.mockImplementationOnce(() =>
          Effect.fail(cancellationFailure)
        );
        const holds = makeHolds({ dotypos });
        const refusal = await refuseAttaching(dotyposId);

        try {
          const failure = await holds.holdFailure(holdRequest({ author }));

          expect(failure).toBe(cancellationFailure);
        } finally {
          await refusal.drop();
        }
        const rows = await rowsOf(author);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          reservationState: "cancellation_failed",
          failureCode: "attach_failed_cancel_failed",
          dotyposReservationId: dotyposId,
        });
        expect(rows[0]?.reservationCreatedAt).not.toBeNull();
        expect(dotypos.cancelReservation.mock.calls).toEqual([[dotyposId]]);
      });

      const failedEntryPackAttachment = async (options: {
        readonly resumeDraft?: true;
        readonly queueDown?: true;
      }) => {
        const author = await newAuthor();
        const base = holdRequest({ author });
        if (base.reservation.kind !== "cowork")
          throw new Error("Expected cowork");
        const request = {
          ...base,
          entryPack: {
            passId: orderIdSchema.make(crypto.randomUUID()),
            holderAccountId: author,
            tier: "open-space" as const,
            date: base.reservation.date,
          },
        };
        const dotypos = makeDotypos();
        const cancelFailed = dotyposUnavailable("cancelReservation");
        dotypos.cancelReservation.mockImplementationOnce(() =>
          Effect.fail(cancelFailed)
        );
        const holds = makeHolds({
          dotypos,
          observeReservations: (repository) => ({
            ...repository,
            checkEntryPackAvailable: () => Effect.void,
            attachHold: () => Effect.fail(new EntryPackUnavailableError({})),
          }),
        });
        if (options.resumeDraft) {
          const createFailed = dotyposUnavailable("createReservation");
          dotypos.createReservation.mockImplementationOnce(() =>
            Effect.fail(createFailed)
          );
          expect(await holds.holdFailure(request)).toBe(createFailed);
          const [draft] = await rowsOf(author);
          const earlierDeadline = requireValue(
            requireValue(draft).reservationHoldExpiresAt
          ).subtract({
            minutes: 3,
          });
          await postgres.db
            .update(workspaceReservations)
            .set({ reservationHoldExpiresAt: earlierDeadline })
            .where(eq(workspaceReservations.id, requireValue(draft).id))
            .pipe(Effect.runPromise);
        }
        if (options.queueDown) {
          holds.enqueueCleanup.mockImplementationOnce((input) =>
            ReservationHoldCleanupScheduleService.pipe(
              Effect.flatMap((service) => service.enqueueCleanup(input)),
              Effect.provide(
                ReservationHoldCleanupScheduleService.Default.pipe(
                  Layer.provide(
                    Layer.mock(QueuePublisher, {
                      publish: ({ topic }) =>
                        Effect.fail(
                          new QueueMessageSendError({
                            topic,
                            cause: new Error("Synthetic queue failure"),
                          })
                        ),
                    })
                  )
                )
              )
            )
          );
        }
        expect(await holds.holdFailure(request)).toBe(cancelFailed);
        const [failed] = await rowsOf(author);
        expect(failed).toMatchObject({
          reservationState: "cancellation_failed",
          holdOutcome: "cancellation_owed",
          dotyposReservationId: dotypos.createdHolds[0],
        });
        const cleanup = ReservationHoldCleanupService.Default.pipe(
          Layer.provide(noSharedPaymentWindow),
          Layer.provide(UnpaidHoldRelease.Default),
          Layer.provide(
            Layer.mergeAll(
              WorkspaceReservationRepository.Default.pipe(
                Layer.provide(postgres.layer)
              ),
              WorkspaceDatabaseAdvisoryLock.makeLayer(postgres.databasePool),
              Layer.mock(PaymentLifecycleRepository, {}),
              Layer.mock(ProviderPaymentFinalizationService, {}),
              recordCheckoutAnalytics().layer,
              Layer.mock(DotyposService, holdReleaseDotypos(dotypos))
            )
          )
        );
        return {
          cleanup,
          dotypos,
          failed: requireValue(failed),
          enqueueCleanup: holds.enqueueCleanup,
        };
      };

      test("cancels a resumed draft through the queue using its stored deadline", async () => {
        const { cleanup, failed, enqueueCleanup, dotypos } =
          await failedEntryPackAttachment({ resumeDraft: true });
        expect(enqueueCleanup).toHaveBeenCalledTimes(1);
        const [queued] = requireValue(enqueueCleanup.mock.calls[0]);
        expect(queued.orderId).toBe(failed.id);
        expect(
          await deliverScheduledHoldCleanup(
            {
              orderId: queued.orderId,
              reservationHoldExpiresAtIso:
                queued.reservationHoldExpiresAt.toString(),
            },
            requireValue(failed.reservationHoldExpiresAt).add({ seconds: 1 })
          ).pipe(Effect.provide(cleanup), Effect.runPromise)
        ).toBe("cancelled");
        expect(await rowOf(failed.id)).toMatchObject({
          reservationState: "cancelled",
        });
        expect(dotypos.cancelReservation).toHaveBeenCalledTimes(2);
      });

      test("a failed pack attachment remains sweepable after a transient Dotypos failure", async () => {
        const { cleanup, failed, dotypos } = await failedEntryPackAttachment({
          queueDown: true,
        });
        const sweep = () =>
          ReservationHoldCleanupService.pipe(
            Effect.flatMap((service) =>
              service.sweepExpiredHolds({
                now: requireValue(failed.reservationHoldExpiresAt).add({
                  seconds: 1,
                }),
                limit: 100,
              })
            ),
            Effect.provide(cleanup),
            Effect.runPromise
          );
        let firstRead = true;
        const readHoldStatus = requireValue(
          dotypos.getReservationStatus.getMockImplementation()
        );
        dotypos.getReservationStatus.mockImplementation((id) => {
          if (id === failed.dotyposReservationId && firstRead) {
            firstRead = false;
            return Effect.fail(dotyposUnavailable("getReservationStatus"));
          }
          return readHoldStatus(id);
        });
        expect((await sweep()).failed).toBeGreaterThanOrEqual(1);
        expect(await rowOf(failed.id)).toMatchObject({
          reservationState: "cancellation_failed",
          holdOutcome: "cancellation_owed",
        });
        expect((await sweep()).cancelled).toBeGreaterThanOrEqual(1);
        expect(await rowOf(failed.id)).toMatchObject({
          reservationState: "cancelled",
        });
        expect(
          dotypos.cancelReservation.mock.calls.filter(
            ([id]) => id === failed.dotyposReservationId
          )
        ).toHaveLength(2);
      });

      test("refuses an attempt whose hold creation stays in flight", async () => {
        const author = await newAuthor();
        const holds = makeHolds();
        const request = holdRequest({ author });
        await workspaceFixtures(postgres.db)
          .reservation({
            stage: { reservation: "creating_hold" },
            author,
            customer: request.booking.customer,
            overrides: { checkoutAttemptKey: storedAttemptKey(request) },
          })
          .pipe(Effect.runPromise);

        const failure = await holds
          .hold(request)
          .pipe(Effect.flip, withInstantSleeps, Effect.runPromise);

        expect(failure._tag).toBe("CheckoutAttemptUnavailableError");
        expect(holds.dotypos.createReservation).not.toHaveBeenCalled();
        const rows = await rowsOf(author);
        expect(rows.map((row) => row.reservationState)).toEqual([
          "creating_hold",
        ]);
      });

      test.each([
        ["hold", "held"],
        ["draft", "draft"],
      ] as const)(
        "refuses to resume an attempt whose %s another account authored",
        async (_label, state) => {
          const holder = await newAuthor();
          const other = await newAuthor();
          const dotypos = makeDotypos();
          if (state === "draft") {
            // A failed hold creation leaves the holder's attempt a draft.
            dotypos.createReservation.mockImplementationOnce(() =>
              Effect.fail(dotyposUnavailable("createReservation"))
            );
          }
          const holds = makeHolds({ dotypos });
          const request = holdRequest({ author: holder });
          await holds.hold(request).pipe(Effect.result, Effect.runPromise);

          const failure = await holds.holdFailure({
            ...request,
            booking: { ...request.booking, author: other },
          });

          expect(failure._tag).toBe("CheckoutAttemptUnavailableError");
          expect(dotypos.createReservation).toHaveBeenCalledTimes(1);
          expect(await rowsOf(other)).toEqual([]);
          expect((await rowsOf(holder))[0]?.reservationState).toBe(state);
        }
      );

      test("reports the conflict when the request holding the claim leaves no usable hold", async () => {
        const author = await newAuthor();
        const request = holdRequest({ author });
        const creationFailure = dotyposUnavailable("createReservation");
        const dotypos = makeDotypos();
        dotypos.createReservation.mockImplementation(() =>
          Effect.fail(creationFailure)
        );
        const holds = makeRacingHolds(dotypos);

        const outcomes = await race(holds, request);

        expect(dotypos.createReservation).toHaveBeenCalledTimes(1);
        expect(
          outcomes.map((outcome) =>
            Result.isSuccess(outcome) ? outcome.success : outcome.failure
          )
        ).toEqual(
          expect.arrayContaining([{ kind: "contended" }, creationFailure])
        );
        const rows = await rowsOf(author);
        expect(rows.map((row) => row.reservationState)).toEqual(["draft"]);
      });

      test("moves an attempt whose reservation ended into the attempt's own session", async () => {
        const author = await newAuthor();
        const holds = makeHolds();
        const request = holdRequest({ author });
        await holds.holdForAttempt(request);
        const [ended] = await rowsOf(author);
        await postgres.pool.query(
          `update workspace_reservations
              set reservation_state = 'cancelled', reservation_cancelled_at = now()
            where id = $1`,
          [requireValue(ended).id]
        );

        const hold = await holds.holdForAttempt(request);

        const replacement = (await rowsOf(author)).find(
          (row) => row.id !== requireValue(ended).id
        );
        expect(hold).toEqual({
          kind: "created",
          reservationId: requireValue(replacement).id,
          checkoutSessionId: promoteCheckoutAttemptToSessionId(
            request.checkout.attemptId
          ),
          reservationHoldExpiresAt: expect.any(Temporal.Instant),
        });
        expectStoredHoldDeadline(hold, replacement);
        expect(replacement?.checkoutSessionKey).not.toBe(
          requireValue(ended).checkoutSessionKey
        );
        expect(holds.dotypos.createReservation).toHaveBeenCalledTimes(2);
      });

      test("refuses an attempt whose unpaid hold lapsed", async () => {
        const author = await newAuthor();
        const holds = makeHolds();
        const request = holdRequest({ author });
        await holds.holdForAttempt(request);
        const [lapsed] = await rowsOf(author);
        await postgres.pool.query(
          `update workspace_reservations
              set reservation_hold_expires_at = now() - interval '1 minute'
            where id = $1`,
          [requireValue(lapsed).id]
        );

        const failure = await holds.holdFailure(request);

        expect(failure._tag).toBe("CheckoutAttemptUnavailableError");
        expect(await rowsOf(author)).toHaveLength(1);
        expect(holds.dotypos.createReservation).toHaveBeenCalledTimes(1);
        expect(holds.dotypos.cancelReservation).not.toHaveBeenCalled();
      });

      test("refuses to reuse an attempt's hold without a stored deadline", async () => {
        const author = await newAuthor();
        const holds = makeHolds();
        const request = holdRequest({ author });
        await holds.holdForAttempt(request);
        const [undated] = await rowsOf(author);
        await postgres.pool.query(
          `update workspace_reservations
              set reservation_hold_expires_at = null
            where id = $1`,
          [requireValue(undated).id]
        );

        const failure = await holds.holdFailure(request);

        expect(failure._tag).toBe("CheckoutAttemptUnavailableError");
        expect(await rowsOf(author)).toHaveLength(1);
        expect(holds.dotypos.createReservation).toHaveBeenCalledTimes(1);
      });

      describe("after a try that left a draft without a hold", () => {
        /** A session whose latest try Dotypos refused, and its customer. */
        const refusedInSession = async (dotypos = makeDotypos()) => {
          const author = await newAuthor();
          dotypos.createReservation.mockImplementationOnce(() =>
            Effect.fail(dotyposUnavailable("createReservation"))
          );
          const holds = makeHolds({ dotypos });
          const sessionId = newSessionId();
          const customer = syntheticDotyposCustomerId();
          const submission = () => holdRequest({ author, sessionId, customer });
          const refused = submission();
          await holds.holdFailure(refused);
          return { author, holds, sessionId, refused, submission };
        };

        /** The bookings Dotypos holds: every one created and not cancelled. */
        const liveIn = ({ createdHolds, cancelReservation }: Dotypos) =>
          createdHolds.filter(
            (id) => !cancelReservation.mock.calls.some(([gone]) => gone === id)
          );

        test.each([
          ["Dotypos refused", undefined],
          ["the entry pack was refused for", "entry_pack_unavailable"],
        ] as const)(
          "books a changed form at once past a draft %s",
          async (_label, holdOutcome) => {
            const { author, holds, submission } = await refusedInSession();
            const [draft] = await rowsOf(author);
            const draftId = requireValue(draft).id;
            if (holdOutcome) {
              await postgres.db
                .update(workspaceReservations)
                .set({ holdOutcome })
                .where(eq(workspaceReservations.id, draftId))
                .pipe(Effect.runPromise);
            }

            const startedAt = performance.now();
            const hold = await holds.holdForAttempt(submission());

            expect(performance.now() - startedAt).toBeLessThan(2000);
            expect(hold.kind).toBe("created");
            expect(await rowOf(draftId)).toMatchObject({
              reservationState: "hold_expired",
              holdOutcome: "replaced",
              dotyposReservationId: null,
            });
          }
        );

        test("keeps one hold however often the customer changes the form or goes back", async () => {
          const { author, holds, refused, submission } =
            await refusedInSession();
          await holds.holdForAttempt(submission());
          await holds.holdForAttempt(submission());
          holds.dotypos.createReservation.mockImplementationOnce(() =>
            Effect.fail(dotyposUnavailable("createReservation"))
          );
          await holds.holdFailure(submission());
          await holds.holdForAttempt(submission());
          await holds.holdForAttempt(refused);

          const held = (await rowsOf(author)).filter(
            ({ reservationState }) => reservationState === "held"
          );
          expect(liveIn(holds.dotypos)).toEqual(
            held.map((row) => requireValue(row.dotyposReservationId))
          );
          expect(held).toHaveLength(1);
        });

        test("makes no hold for the same form once a changed one replaced its draft", async () => {
          const dotypos = makeDotypos();
          const { author, refused, submission } =
            await refusedInSession(dotypos);
          const drafted = Effect.runSync(Latch.make());
          const replaced = Effect.runSync(Latch.make());
          const again = makeHolds({
            dotypos,
            observeReservations: (reservations) => ({
              ...reservations,
              claimHoldCreation: (id) =>
                drafted.open.pipe(
                  Effect.andThen(replaced.await),
                  Effect.andThen(reservations.claimHoldCreation(id))
                ),
            }),
          }).holdForAttempt(refused);
          await drafted.await.pipe(Effect.runPromise);

          const changed = await makeHolds({ dotypos }).holdForAttempt(
            submission()
          );
          await replaced.open.pipe(Effect.runPromise);

          expect(changed.kind).toBe("created");
          expect(await again).toEqual({ kind: "contended" });
          expect(liveIn(dotypos)).toHaveLength(1);
          expect(
            (await rowsOf(author)).map((row) => row.reservationState)
          ).toEqual(["hold_expired", "held"]);
        });

        test("ends with one hold when the same and a changed form race", async () => {
          for (let round = 0; round < 12; round += 1) {
            const { author, holds, refused, submission } =
              await refusedInSession();
            const outcomes = await race(holds, refused, submission());

            const held = (await rowsOf(author)).filter(
              ({ reservationState }) => reservationState === "held"
            );
            expect(outcomes.some(Result.isSuccess)).toBe(true);
            expect(liveIn(holds.dotypos)).toEqual(
              held.map((row) => requireValue(row.dotyposReservationId))
            );
            expect(held).toHaveLength(1);
          }
        });

        test("leaves another account's draft alone and books beside it", async () => {
          const { author, holds, sessionId } = await refusedInSession();
          const other = await newAuthor();
          const request = holdRequest({ author: other, sessionId });

          expect(await holds.holdForAttempt(request)).toMatchObject({
            kind: "created",
            checkoutSessionId: promoteCheckoutAttemptToSessionId(
              request.checkout.attemptId
            ),
          });
          expect(
            (await rowsOf(author)).map((row) => row.reservationState)
          ).toEqual(["draft"]);
        });
      });

      test("stops waiting for a hold still being made in time for the app to hear it", async () => {
        const waitedOut = async (channel: "site" | "agent") => {
          const author = await newAuthor();
          const holds = makeHolds();
          const sessionId = newSessionId();
          const customer = syntheticDotyposCustomerId();
          const agent = agentOf("https://agent.example/client", "selection");
          const submission = () =>
            holdRequest({
              author,
              sessionId,
              customer,
              ...(channel === "agent" && { agent }),
            });
          holds.dotypos.createReservation.mockImplementationOnce(() =>
            Effect.fail(dotyposUnavailable("createReservation"))
          );
          await holds.holdFailure(submission());
          // Another request is making the hold and hasn't heard back yet.
          await postgres.db
            .update(workspaceReservations)
            .set({
              reservationState: "creating_hold",
              updatedAt: Temporal.Now.instant(),
            })
            .where(eq(workspaceReservations.authorAccountId, author))
            .pipe(Effect.runPromise);

          const startedAt = performance.now();
          const failure = await holds.holdFailure(submission());
          const waited = performance.now() - startedAt;

          expect(failure).toMatchObject({
            _tag: "CheckoutAttemptUnavailableError",
            stillInProgress: true,
          });
          expect(holds.dotypos.createReservation).toHaveBeenCalledTimes(1);
          expect(
            (await rowsOf(author)).map((row) => row.reservationState)
          ).toEqual(["creating_hold"]);
          return waited;
        };

        // An agent's repeat waits twice, for its request and for its attempt.
        // Real time, because the database answers in it.
        const waits = await Promise.all([
          waitedOut("site"),
          waitedOut("agent"),
        ]);

        for (const waited of waits) {
          expect(waited).toBeGreaterThan(5000);
          // The app gives up after 15 seconds.
          expect(waited).toBeLessThan(10_000);
        }
      }, 20_000);

      test("drafts nothing for an unavailable selection", async () => {
        const author = await newAuthor();
        const unavailable = new WorkspaceTableUnavailableError({
          date: "2099-06-10",
          reservation: {
            kind: "cowork",
            entryTier: "open-space",
          },
        });
        const holds = makeHolds({
          ensureAvailable: mock(() => Effect.fail(unavailable)),
        });

        const failure = await holds.holdFailure(holdRequest({ author }));

        expect(failure).toBe(unavailable);
        expect(await rowsOf(author)).toEqual([]);
        expect(holds.dotypos.createReservation).not.toHaveBeenCalled();
      });
    });

    describe("in a session that already holds a reservation", () => {
      const holdInSession = async () => {
        const author = await newAuthor();
        const holds = makeHolds();
        const sessionId = newSessionId();
        const customer = syntheticDotyposCustomerId();
        const first = holdRequest({ author, sessionId, customer });
        await holds.holdForAttempt(first);
        const [previous] = await rowsOf(author);
        const next = holdRequest({ author, sessionId, customer });
        return {
          author,
          holds,
          sessionId,
          customer,
          previous: requireValue(previous, "previous hold"),
          next,
        };
      };

      test("cancels the previous hold in Dotypos and holds the new attempt in the same session", async () => {
        const { author, holds, sessionId, previous, next } =
          await holdInSession();

        const hold = await holds.holdForAttempt(next);

        const rows = await rowsOf(author);
        const replacement = rows.find((row) => row.id !== previous.id);
        expect(hold).toEqual({
          kind: "created",
          reservationId: requireValue(replacement).id,
          checkoutSessionId: sessionId,
          reservationHoldExpiresAt: expect.any(Temporal.Instant),
          earlierBookingReleased: true,
        });
        expectStoredHoldDeadline(hold, replacement);
        expect(holds.dotypos.getReservationStatus.mock.calls).toEqual([
          [requireValue(previous.dotyposReservationId)],
        ]);
        expect(holds.dotypos.cancelReservation.mock.calls).toEqual([
          [requireValue(previous.dotyposReservationId)],
        ]);
        expect(await rowOf(previous.id)).toMatchObject({
          reservationState: "cancelled",
          reservationCancelledAt: expect.anything(),
        });
        expect(replacement).toMatchObject({
          reservationState: "held",
          checkoutSessionKey: previous.checkoutSessionKey,
        });
        expect(holds.dotypos.createReservation).toHaveBeenCalledTimes(2);
        // The replacement checks availability again once the previous hold
        // is cancelled.
        expect(holds.ensureAvailable).toHaveBeenCalledTimes(2);
      });

      test("cancels the claimed previous hold locally when the new selection is unavailable", async () => {
        const { author, holds, previous, next } = await holdInSession();
        const unavailable = new WorkspaceTableUnavailableError({
          date: "2099-06-10",
          reservation: {
            kind: "cowork",
            entryTier: "open-space",
          },
        });
        holds.ensureAvailable.mockImplementationOnce(() =>
          Effect.fail(unavailable)
        );

        const failure = await holds.holdFailure(next);

        expect(failure).toMatchObject({
          _tag: "WorkspaceTableUnavailableError",
          date: unavailable.date,
          reservation: unavailable.reservation,
          earlierBookingReleased: true,
        });
        expect(holds.dotypos.cancelReservation.mock.calls).toEqual([
          [requireValue(previous.dotyposReservationId)],
        ]);
        const rows = await rowsOf(author);
        expect(rows.map((row) => [row.id, row.reservationState])).toEqual([
          [previous.id, "cancelled"],
        ]);
      });

      test("says the earlier booking is gone when the new one finds no table", async () => {
        const { author, holds, previous, next } = await holdInSession();
        holds.assignTableId.mockImplementationOnce(() =>
          Effect.fail(
            new TableAssignmentUnavailableError({
              requiredTags: [],
              message: "No table",
            })
          )
        );

        expect(await holds.holdFailure(next)).toMatchObject({
          _tag: "TableAssignmentUnavailableError",
          earlierBookingReleased: true,
        });
        expect(
          (await rowsOf(author)).find(({ id }) => id === previous.id)
        ).toMatchObject({
          reservationState: "cancelled",
          cancellationCause: "checkout_superseded",
        });
      });

      test("says the earlier booking is gone when Dotypos doesn't take the new one", async () => {
        const { holds, next } = await holdInSession();
        holds.dotypos.createReservation.mockImplementationOnce(() =>
          Effect.fail(dotyposUnavailable("createReservation"))
        );

        expect(await holds.holdFailure(next)).toMatchObject({
          _tag: "DotyposUnavailable",
          earlierBookingReleased: true,
        });

        // The same attempt books it, and it releases nothing this time.
        const hold = await holds.holdForAttempt(next);
        expect(hold.kind).toBe("created");
        expect(hold).not.toHaveProperty("earlierBookingReleased");
      });

      test("claims no release when the earlier booking stays held", async () => {
        const { holds, next } = await holdInSession();
        holds.dotypos.cancelReservation.mockImplementationOnce(() =>
          Effect.fail(dotyposUnavailable("cancelReservation"))
        );
        holds.ensureAvailable.mockImplementationOnce(() =>
          Effect.fail(
            new WorkspaceTableUnavailableError({
              date: "2099-06-10",
              reservation: { kind: "cowork", entryTier: "open-space" },
            })
          )
        );

        const failure = await holds.holdFailure(next);

        expect(failure).toMatchObject({
          _tag: "WorkspaceTableUnavailableError",
        });
        expect(failure).not.toHaveProperty("earlierBookingReleased");
      });

      test("moves into the attempt's own session instead of cancelling a hold whose payment started", async () => {
        const { author, holds, previous, next } = await holdInSession();
        await setPaymentState(previous.id, "pending");

        const hold = await holds.holdForAttempt(next);

        const replacement = (await rowsOf(author)).find(
          (row) => row.id !== previous.id
        );
        expect(hold).toMatchObject({
          kind: "created",
          reservationId: requireValue(replacement).id,
          checkoutSessionId: promoteCheckoutAttemptToSessionId(
            next.checkout.attemptId
          ),
        });
        expect(replacement?.checkoutSessionKey).not.toBe(
          previous.checkoutSessionKey
        );
        expect(await rowOf(previous.id)).toMatchObject({
          reservationState: "held",
          paymentState: "pending",
        });
        expect(holds.dotypos.getReservationStatus).not.toHaveBeenCalled();
        expect(holds.dotypos.cancelReservation).not.toHaveBeenCalled();
      });

      test("books past a hold Dotypos no longer keeps pending, in a session named after it", async () => {
        const { author, holds, previous, next } = await holdInSession();
        holds.dotypos.getReservationStatus.mockImplementationOnce(() =>
          Effect.succeed<DotyposReservationStatus>("CONFIRMED")
        );

        const hold = await holds.holdForAttempt(next);

        expect(hold).toMatchObject({
          kind: "created",
          checkoutSessionId: `after-${previous.id}`,
        });
        expect(holds.dotypos.cancelReservation).not.toHaveBeenCalled();
        expect(await rowOf(previous.id)).toMatchObject({
          reservationState: "cancellation_failed",
          failureCode: "checkout_supersession_cancel_failed",
        });
        expect(await rowsOf(author)).toHaveLength(2);
      });

      test("books past a hold Dotypos fails to cancel, in a session named after it", async () => {
        const { author, holds, previous, next } = await holdInSession();
        holds.dotypos.cancelReservation.mockImplementationOnce(() =>
          Effect.fail(dotyposUnavailable("cancelReservation"))
        );

        const hold = await holds.holdForAttempt(next);

        expect(hold).toMatchObject({
          kind: "created",
          checkoutSessionId: `after-${previous.id}`,
        });
        expect(await rowOf(previous.id)).toMatchObject({
          reservationState: "cancellation_failed",
          failureCode: "checkout_supersession_cancel_failed",
        });
        expect(await rowsOf(author)).toHaveLength(2);
      });

      test.each([
        ["still held in Dotypos", false],
        ["cancelled by its cleanup", true],
      ] as const)(
        "keeps one hold however often the form changes after a failed cancellation, the first %s",
        async (_label, cleanedUp) => {
          const { author, holds, sessionId, customer, previous, next } =
            await holdInSession();
          const change = () => holdRequest({ author, sessionId, customer });
          holds.dotypos.cancelReservation.mockImplementationOnce(() =>
            Effect.fail(dotyposUnavailable("cancelReservation"))
          );
          await holds.holdForAttempt(next);
          if (cleanedUp) {
            // As hold cleanup leaves it: the cause and the failure stay.
            await postgres.db
              .update(workspaceReservations)
              .set({
                reservationState: "cancelled",
                reservationCancelledAt: Temporal.Now.instant(),
              })
              .where(eq(workspaceReservations.id, previous.id))
              .pipe(Effect.runPromise);
          }

          await holds.holdForAttempt(change());
          const last = await holds.holdForAttempt(change());

          expect(last).toMatchObject({
            kind: "created",
            earlierBookingReleased: true,
          });
          const held = (await rowsOf(author)).filter(
            ({ reservationState }) => reservationState === "held"
          );
          expect(held.map(({ id }) => id)).toEqual([
            last.kind === "created" ? last.reservationId : "",
          ]);
        }
      );

      test("moves into the attempt's own session instead of superseding another account's hold", async () => {
        const { holds, sessionId, previous } = await holdInSession();
        const other = await newAuthor();

        const hold = await holds.holdForAttempt(
          holdRequest({ author: other, sessionId })
        );

        const [otherHold] = await rowsOf(other);
        expect(hold).toMatchObject({
          kind: "created",
          reservationId: requireValue(otherHold).id,
        });
        expect(hold).not.toMatchObject({ checkoutSessionId: sessionId });
        expect(otherHold?.checkoutSessionKey).not.toBe(
          previous.checkoutSessionKey
        );
        expect(await rowOf(previous.id)).toMatchObject({
          reservationState: "held",
        });
        expect(holds.dotypos.cancelReservation).not.toHaveBeenCalled();
      });

      test.each([
        ["Dotypos didn't cancel", { cancellationCause: "checkout_superseded" }],
        ["whose reply was lost", { holdOutcome: "left_for_staff" }],
      ] as const)(
        "another account never enters the session named after a hold %s",
        async (_label, left) => {
          const { author, holds, sessionId, previous, next } =
            await holdInSession();
          await postgres.db
            .update(workspaceReservations)
            .set({ reservationState: "cancellation_failed", ...left })
            .where(eq(workspaceReservations.id, previous.id))
            .pipe(Effect.runPromise);
          const other = await newAuthor();
          const request = holdRequest({ author: other, sessionId });

          // The other account comes first, so it would find the session empty.
          expect(await holds.holdForAttempt(request)).toMatchObject({
            kind: "created",
            checkoutSessionId: promoteCheckoutAttemptToSessionId(
              request.checkout.attemptId
            ),
          });
          expect(await holds.holdForAttempt(next)).toMatchObject({
            kind: "created",
            checkoutSessionId: `after-${previous.id}`,
          });

          const keys = [...(await rowsOf(author)), ...(await rowsOf(other))]
            .filter(({ reservationState }) => reservationState === "held")
            .map(({ checkoutSessionKey }) => checkoutSessionKey);
          expect(new Set(keys).size).toBe(2);
          expect(holds.dotypos.cancelReservation).not.toHaveBeenCalled();
        }
      );

      test("changes to a Team Table past a draft left in the attempt's own session", async () => {
        const holds = makeHolds({
          teamPlan: () =>
            Effect.succeed({
              tableId: DotyposTableIdSchema.make("team-table"),
              moves: [],
            }),
          providerReads: {
            listActiveReservationsOverlapping: () => Effect.succeed([]),
            getReservationWithoutCustomer: (id) =>
              Effect.succeed(dotyposHoldFixture(id)),
          },
        });
        const author = await newAuthor();
        const sessionId = newSessionId();
        const customer = syntheticDotyposCustomerId();
        const paying = holdRequest({ author, sessionId, customer });
        await holds.holdForAttempt(paying);
        await setPaymentState(
          requireValue((await rowsOf(author))[0]).id,
          "pending"
        );
        holds.dotypos.createReservation.mockImplementationOnce(() =>
          Effect.fail(dotyposUnavailable("createReservation"))
        );
        const refused = holdRequest({ author, sessionId, customer });
        await holds.holdFailure(refused);
        holds.dotypos.createReservation.mockImplementationOnce((input) =>
          Effect.succeed(dotyposCreatedReservationFixture("team-hold", input))
        );
        const table = Schema.decodeUnknownSync(
          reservationOrderIssuanceSchema("CZ")
        )({
          ...reservation,
          kind: "table",
          seats: 4,
          startsAt: "2099-06-10T09:00:00Z",
          endsAt: "2099-06-10T09:15:00Z",
        });
        if (table.kind !== "table") throw new Error("Expected a Team Table");
        const quote = await getTableReservationQuote(table).pipe(
          Effect.runPromise
        );

        const hold = await holds.holdForAttempt({
          ...refused,
          reservation: table,
          checkoutDetails: getTableCheckoutDetails({
            locale: "en-US",
            reservation: table,
            quote,
            legalEvidence: {},
          }),
          recheckTeamTableAuthority: Effect.void,
        });

        const [, draft, ...others] = await rowsOf(author);
        expect(hold).toMatchObject({
          kind: "created",
          checkoutSessionId: `after-${requireValue(draft).id}`,
        });
        expect(draft?.reservationState).toBe("hold_expired");
        expect(others.map((row) => row.reservationState)).toEqual(["held"]);
      });

      test("supersedes the hold it left in the attempt's own session after moving there", async () => {
        const { author, holds, sessionId, customer, previous } =
          await holdInSession();
        await setPaymentState(previous.id, "pending");
        const attemptId = newAttemptId();
        const ownSessionId = promoteCheckoutAttemptToSessionId(attemptId);
        await holds.holdForAttempt(
          holdRequest({ author, sessionId, attemptId, customer })
        );
        const [rotated] = (await rowsOf(author)).filter(
          (row) => row.id !== previous.id
        );

        // The same attempt with another selection is a new attempt key in
        // the same own session, whose hold it supersedes.
        const hold = await holds.holdForAttempt(
          holdRequest({
            author,
            sessionId,
            attemptId,
            customer,
            reservation: reservationWithCoffee,
          })
        );

        const replacement = (await rowsOf(author)).find(
          (row) => row.id !== previous.id && row.id !== requireValue(rotated).id
        );
        expect(hold).toEqual({
          kind: "created",
          reservationId: requireValue(replacement).id,
          checkoutSessionId: ownSessionId,
          reservationHoldExpiresAt: expect.any(Temporal.Instant),
          earlierBookingReleased: true,
        });
        expectStoredHoldDeadline(hold, replacement);
        expect(replacement?.checkoutSessionKey).toBe(
          requireValue(rotated).checkoutSessionKey
        );
        expect(await rowOf(requireValue(rotated).id)).toMatchObject({
          reservationState: "cancelled",
        });
        expect(holds.dotypos.cancelReservation.mock.calls).toEqual([
          [requireValue(requireValue(rotated).dotyposReservationId)],
        ]);
        expect(await rowOf(previous.id)).toMatchObject({
          reservationState: "held",
          paymentState: "pending",
        });
      });

      test("refuses an attempt whose reservation ended in its own session", async () => {
        const author = await newAuthor();
        const holds = makeHolds();
        const attemptId = newAttemptId();
        const request = holdRequest({
          author,
          attemptId,
          sessionId: promoteCheckoutAttemptToSessionId(attemptId),
        });
        await holds.holdForAttempt(request);
        const [held] = await rowsOf(author);
        await postgres.pool.query(
          `update workspace_reservations
              set reservation_state = 'cancelled', reservation_cancelled_at = now()
            where id = $1`,
          [requireValue(held).id]
        );

        const failure = await holds.holdFailure(request);

        expect(failure._tag).toBe("CheckoutAttemptUnavailableError");
        expect(await rowsOf(author)).toHaveLength(1);
        expect(holds.dotypos.createReservation).toHaveBeenCalledTimes(1);
      });
    });

    describe("when the same submission comes again after payment started", () => {
      const paymentAuthors: CustomerAccountId[] = [];
      const payments = coworkCardPayments(postgres, () =>
        NexiOrderIdSchema.make(`order-${crypto.randomUUID()}`)
      );
      afterEach(async () => {
        await payments.forget(paymentAuthors);
        paymentAuthors.length = 0;
      });

      const heldRow = Effect.fnUntraced(function* (author: CustomerAccountId) {
        const [row] = yield* Effect.promise(() => rowsOf(author));
        return requireValue(row, "held booking");
      });
      const startPayment = (author: CustomerAccountId) =>
        heldRow(author).pipe(Effect.flatMap(payments.start));
      const completePayment = (author: CustomerAccountId) =>
        heldRow(author).pipe(Effect.flatMap(payments.complete));

      const bookOnce = async () => {
        const author = await newAuthor();
        paymentAuthors.push(author);
        const dotypos = makeDotypos();
        const request = holdRequest({ author });
        await makeHolds({ dotypos }).holdForAttempt(request);
        const [booked] = await rowsOf(author);
        return {
          author,
          dotypos,
          request,
          booked: requireValue(booked, "booking"),
        };
      };

      /** One Dotypos booking, one order and one payment, whatever ran. */
      const expectOneBooking = async (
        booking: Awaited<ReturnType<typeof bookOnce>>,
        paymentState: "pending" | "paid"
      ) => {
        const { author, booked, dotypos } = booking;
        expect(dotypos.createReservation).toHaveBeenCalledTimes(1);
        expect(dotypos.cancelReservation).not.toHaveBeenCalled();
        expect(
          (await rowsOf(author)).map((row) => [
            row.id,
            row.reservationState,
            row.paymentState,
          ])
        ).toEqual([[booked.id, "held", paymentState]]);
        const { rows } = await postgres.pool.query(
          `select
             (select count(*)::int from orders where id = $1) as orders,
             (select count(*)::int from payment_attempts
               where workspace_reservation_id = $1) as payments`,
          [booked.id]
        );
        expect(rows).toEqual([{ orders: 1, payments: 1 }]);
      };

      test.each(["pending", "paid"] as const)(
        "leads to the booking whose payment is %s",
        async (paymentState) => {
          const booking = await bookOnce();
          const { author, booked, dotypos, request } = booking;
          await startPayment(author).pipe(Effect.runPromise);
          if (paymentState === "paid")
            await completePayment(author).pipe(Effect.runPromise);

          const holds = makeHolds({ dotypos });
          for (const _again of [1, 2]) {
            expect(await holds.holdFailure(request)).toMatchObject({
              _tag: "CheckoutAttemptBookedError",
              accountId: author,
              orderId: booked.id,
            });
          }

          await expectOneBooking(booking, paymentState);
        }
      );

      // Each step of the payment lands at the moment the repeat reads or
      // reuses the booking.
      test.each([
        ["starts before the repeat reads it", "start", "before"],
        ["starts after the repeat read it", "start", "after"],
        ["completes before the repeat reads it", "complete", "before"],
        ["completes after the repeat read it", "complete", "after"],
      ] as const)(
        "books nothing more when the payment %s",
        async (_label, step, moment) => {
          const booking = await bookOnce();
          const { author, booked, dotypos, request } = booking;
          if (step === "complete")
            await startPayment(author).pipe(Effect.runPromise);
          const move = await Effect.runPromise(
            Effect.cached(
              (step === "start"
                ? startPayment(author).pipe(Effect.asVoid)
                : completePayment(author)
              ).pipe(Effect.orDie)
            )
          );
          const holds = makeHolds({
            dotypos,
            observeReservations: (reservations) => ({
              ...reservations,
              findByAttemptKeys: (keys) =>
                moment === "before"
                  ? move.pipe(
                      Effect.andThen(reservations.findByAttemptKeys(keys))
                    )
                  : reservations
                      .findByAttemptKeys(keys)
                      .pipe(Effect.tap(() => move)),
            }),
          });

          const outcome = await holds
            .hold(request)
            .pipe(Effect.result, Effect.runPromise);

          expect(outcome).toMatchObject(
            step === "start" && moment === "after"
              ? {
                  _tag: "Success",
                  success: { kind: "reused", reservation: { id: booked.id } },
                }
              : {
                  _tag: "Failure",
                  failure: {
                    _tag: "CheckoutAttemptBookedError",
                    orderId: booked.id,
                  },
                }
          );
          await expectOneBooking(
            booking,
            step === "start" ? "pending" : "paid"
          );
        }
      );

      test.each([1, 2, 3, 4, 5])(
        "books nothing more when repeats race the payment (run %i)",
        async () => {
          const booking = await bookOnce();
          const { author, booked, dotypos, request } = booking;
          await startPayment(author).pipe(Effect.runPromise);
          const holds = makeHolds({ dotypos });
          const again = holds.hold(request).pipe(Effect.flip);

          const [, ...repeats] = await Effect.all(
            [completePayment(author), again, again, again],
            { concurrency: "unbounded" }
          ).pipe(Effect.runPromise);

          for (const repeat of repeats) {
            expect(repeat).toMatchObject({
              _tag: "CheckoutAttemptBookedError",
              orderId: booked.id,
            });
          }
          await expectOneBooking(booking, "paid");
        }
      );

      test("finds a booking made in the attempt's own session", async () => {
        const author = await newAuthor();
        const holds = makeHolds();
        const sessionId = newSessionId();
        await holds.holdForAttempt(holdRequest({ author, sessionId }));
        const [first] = await rowsOf(author);
        await setPaymentState(requireValue(first).id, "paid");
        const second = holdRequest({
          author,
          sessionId,
        });
        const made = await holds.holdForAttempt(second);
        if (made.kind !== "created") throw new Error("Expected a new booking");
        await setPaymentState(made.reservationId, "pending");

        expect(await holds.holdFailure(second)).toMatchObject({
          _tag: "CheckoutAttemptBookedError",
          orderId: made.reservationId,
        });
        expect(await rowsOf(author)).toHaveLength(2);
      });

      test.each(["pending", "paid"] as const)(
        "never reveals another account's %s booking",
        async (paymentState) => {
          const author = await newAuthor();
          const holds = makeHolds();
          const request = holdRequest({ author });
          await holds.holdForAttempt(request);
          const [booked] = await rowsOf(author);
          await setPaymentState(requireValue(booked).id, paymentState);
          const other = await newAuthor();

          const hold = await holds.holdForAttempt({
            ...request,
            booking: { ...request.booking, author: other },
          });

          const [own] = await rowsOf(other);
          expect(hold).toMatchObject({
            kind: "created",
            reservationId: requireValue(own).id,
          });
          expect(await rowsOf(author)).toHaveLength(1);
        }
      );

      test.each(["failed", "cancelled", "expired"] as const)(
        "books again once the %s payment let the place go",
        async (paymentState) => {
          const author = await newAuthor();
          const holds = makeHolds();
          const request = holdRequest({ author });
          await holds.holdForAttempt(request);
          const [ended] = await rowsOf(author);
          await postgres.pool.query(
            `update workspace_reservations
                set payment_state = $2, reservation_state = 'cancelled',
                    reservation_cancelled_at = now()
              where id = $1`,
            [requireValue(ended).id, paymentState]
          );

          expect(await holds.holdForAttempt(request)).toMatchObject({
            kind: "created",
          });
          expect(await rowsOf(author)).toHaveLength(2);
        }
      );
    });

    describe.each(["cowork", "meeting-room", "office", "table"] as const)(
      "when a customer books again the %s they already have",
      (kind) => {
        const { visit, edited, elsewhen } = visits[kind];

        /** One customer, one Dotypos, and as many pages as the test opens. */
        const openBooking = async (
          options: Parameters<typeof makeHolds>[0] = {}
        ) => {
          const author = await newAuthor();
          const customer = syntheticDotyposCustomerId();
          const dotypos = makeDotypos();
          const tableId = DotyposTableIdSchema.make("team-table");
          const openPage = (pageOptions = options) =>
            makeHolds({
              dotypos,
              teamPlan: () => Effect.succeed({ tableId, moves: [] }),
              providerReads: dotypos,
              ...pageOptions,
            });
          const request = (
            input: Partial<Parameters<typeof holdRequest>[0]> = {}
          ): HoldRequest => ({
            ...holdRequest({
              author,
              customer,
              reservation: visit,
              ownBookingChoice: {},
              ...input,
            }),
            ...(kind === "table" && { recheckTeamTableAuthority: Effect.void }),
          });
          const first = request();
          const made = await openPage().holdForAttempt(first);
          if (made.kind !== "created") throw new Error("Expected a booking");
          return {
            author,
            dotypos,
            first,
            firstId: made.reservationId,
            openPage,
            request,
            /** What each of the customer's orders came to, oldest first. */
            orders: async () =>
              (await rowsOf(author))
                .toSorted((a, b) => a.id.localeCompare(b.id))
                .map((row) => [row.reservationState, row.paymentState]),
          };
        };

        test.each(["pending", "paid"] as const)(
          "asks about the %s booking from a reloaded page or a new tab",
          async (paymentState) => {
            const { dotypos, firstId, openPage, orders, request } =
              await openBooking();
            await setPaymentState(firstId, paymentState);

            for (const reservation of [visit, edited]) {
              expect(
                await openPage().holdFailure(request({ reservation }))
              ).toMatchObject({
                _tag: "CheckoutAttemptBookedError",
                orderId: firstId,
                payment: paymentState,
              });
            }

            expect(await orders()).toEqual([["held", paymentState]]);
            expect(dotypos.createReservation).toHaveBeenCalledTimes(1);
            expect(dotypos.cancelReservation).not.toHaveBeenCalled();
          }
        );

        // A full discount or a pass entry settles an order without a payment.
        test("asks about a confirmed booking nobody had to pay for", async () => {
          const { firstId, openPage, orders, request } = await openBooking();
          await setPaymentState(firstId, "paid");
          await postgres.pool.query(
            "update workspace_reservations set reservation_state = 'confirmed' where id = $1",
            [firstId]
          );

          expect(await openPage().holdFailure(request())).toMatchObject({
            _tag: "CheckoutAttemptBookedError",
            orderId: firstId,
            payment: "paid",
          });
          expect(await orders()).toEqual([["confirmed", "paid"]]);
        });

        test("keeps one payable order through Back, an edit and its undo", async () => {
          const { first, firstId, openPage, orders, request } =
            await openBooking();
          await setPaymentState(firstId, "pending");
          const { sessionId } = first.checkout;

          for (const reservation of [edited, visit, elsewhen]) {
            expect(
              await openPage().holdFailure(request({ sessionId, reservation }))
            ).toMatchObject({
              _tag: "CheckoutAttemptBookedError",
              orderId: firstId,
              payment: "pending",
            });
          }

          expect(await orders()).toEqual([["held", "pending"]]);
        });

        test("books another one only when the customer asks for it", async () => {
          const { firstId, openPage, orders, request } = await openBooking();
          await setPaymentState(firstId, "pending");
          const another = await openPage().holdForAttempt(
            request({ ownBookingChoice: { besides: firstId } })
          );
          if (another.kind !== "created")
            throw new Error("Expected another booking");
          expect(await orders()).toEqual([
            ["held", "pending"],
            ["held", "not_started"],
          ]);

          // That answer was about the first booking, not about this one.
          await setPaymentState(another.reservationId, "pending");
          expect(
            await openPage().holdFailure(
              request({ ownBookingChoice: { besides: firstId } })
            )
          ).toMatchObject({
            _tag: "CheckoutAttemptBookedError",
            orderId: another.reservationId,
          });
          expect(await orders()).toHaveLength(2);
        });

        // The app and the assistants, until they can ask their customer.
        describe.each([
          ["a caller that can't ask its customer", undefined],
          [
            "an assistant",
            agentOf("https://agent.example/client", "second place"),
          ],
        ] as const)("from %s", (_caller, agent) => {
          const plain = { ownBookingChoice: undefined, agent };

          test.each(["not_started", "pending", "paid"] as const)(
            "books another one beside an order whose payment is %s",
            async (paymentState) => {
              const { dotypos, firstId, openPage, orders, request } =
                await openBooking();
              await setPaymentState(firstId, paymentState);

              const second = request(plain);
              const made = await openPage().holdForAttempt(second);

              expect(made).toMatchObject({ kind: "created" });
              expect(made).not.toHaveProperty("earlierBookingReleased");
              expect(await orders()).toEqual([
                ["held", paymentState],
                ["held", "not_started"],
              ]);
              expect(dotypos.cancelReservation).not.toHaveBeenCalled();
            }
          );

          test("calls a full place taken", async () => {
            const { firstId, openPage, orders, request } = await openBooking();
            await setPaymentState(firstId, "pending");
            const full = openPage({
              ensureAvailable: mock(() =>
                Effect.fail(
                  new WorkspaceTableUnavailableError({ reservation: visit })
                )
              ),
              teamPlan: () => Effect.succeed(undefined),
            });

            expect((await full.holdFailure(request(plain)))._tag).toBe(
              "WorkspaceTableUnavailableError"
            );
            expect(await orders()).toEqual([["held", "pending"]]);
          });
        });

        test.each(["pending", "paid"] as const)(
          "books nothing more when the same attempt comes again from a caller that can't ask, its payment %s",
          async (paymentState) => {
            const { first, firstId, openPage, orders } = await openBooking();
            await setPaymentState(firstId, paymentState);

            expect(
              await openPage().holdFailure({
                ...first,
                checkout: { ...first.checkout, ownBookingChoice: undefined },
              })
            ).toMatchObject({
              _tag: "CheckoutAttemptBookedError",
              orderId: firstId,
            });
            expect(await orders()).toEqual([["held", paymentState]]);
          }
        );

        // A try that made no hold, and what the same attempt goes on from.
        describe.each([
          ["a draft Dotypos refused", "refused"],
          ["a booking whose reply was lost", "lost"],
        ] as const)("trying again after %s", (_label, failure) => {
          const tryInFirstTab = async () => {
            const author = await newAuthor();
            const customer = syntheticDotyposCustomerId();
            const dotypos = makeDotypos();
            const create = requireValue(
              dotypos.createReservation.getMockImplementation(),
              "createReservation mock"
            );
            dotypos.createReservation.mockImplementationOnce((input) =>
              failure === "refused"
                ? Effect.fail(dotyposUnavailable("createReservation"))
                : create(input).pipe(
                    Effect.andThen(
                      Effect.fail(
                        new DotyposUncertain({
                          operation: "createReservation",
                          request: "reservation.create",
                          reason: "timeout",
                        })
                      )
                    )
                  )
            );
            const tableId = DotyposTableIdSchema.make("team-table");
            const holds = makeHolds({
              dotypos,
              teamPlan: () => Effect.succeed({ tableId, moves: [] }),
              providerReads: {
                ...dotypos,
                listReservations: dotypos.listActiveReservationsOverlapping,
              },
            });
            const request = (
              ownBookingChoice: OwnBookingChoice | undefined = {}
            ): HoldRequest => ({
              ...holdRequest({
                author,
                customer,
                reservation: visit,
                ownBookingChoice,
              }),
              ...(kind === "table" && {
                recheckTeamTableAuthority: Effect.void,
              }),
            });
            const tried = request();
            await holds.holdFailure(tried);
            expect(await rowsOf(author)).toHaveLength(1);
            return { author, holds, request, tried };
          };
          const bookInSecondTab = async ({
            holds,
            request,
          }: Awaited<ReturnType<typeof tryInFirstTab>>) => {
            const made = await holds.holdForAttempt(request());
            if (made.kind !== "created") throw new Error("Expected a booking");
            return made.reservationId;
          };
          const heldOrders = async (author: CustomerAccountId) =>
            (await rowsOf(author))
              .filter(({ reservationState }) => reservationState === "held")
              .map(({ id, paymentState }) => [id, paymentState]);

          test.each(["pending", "paid"] as const)(
            "asks about a booking another tab made meanwhile, its payment %s",
            async (paymentState) => {
              const tab = await tryInFirstTab();
              const orderId = await bookInSecondTab(tab);
              await setPaymentState(orderId, paymentState);

              expect(await tab.holds.holdFailure(tab.tried)).toMatchObject({
                _tag: "CheckoutAttemptBookedError",
                orderId,
                payment: paymentState,
              });
              expect(await heldOrders(tab.author)).toEqual([
                [orderId, paymentState],
              ]);
            }
          );

          test("keeps one hold when another tab made an unpaid one meanwhile", async () => {
            const tab = await tryInFirstTab();
            const replacedId = await bookInSecondTab(tab);

            expect(await tab.holds.holdForAttempt(tab.tried)).toMatchObject({
              earlierBookingReleased: true,
            });

            const held = await heldOrders(tab.author);
            expect(held).toHaveLength(1);
            expect(held[0]?.[0]).not.toBe(replacedId);
          });

          test("books beside it for a caller that can't ask its customer", async () => {
            const tab = await tryInFirstTab();
            const orderId = await bookInSecondTab(tab);
            await setPaymentState(orderId, "pending");

            await tab.holds.holdForAttempt({
              ...tab.tried,
              checkout: { ...tab.tried.checkout, ownBookingChoice: undefined },
            });

            expect(await heldOrders(tab.author)).toHaveLength(2);
          });
        });

        test("asks when a form goes back to a selection it tried before its payment started", async () => {
          const { author, dotypos, firstId, openPage, request } =
            await openBooking();
          await setPaymentState(firstId, "cancelled");
          const sessionId = newSessionId();
          const tried = request({ sessionId, reservation: elsewhen });
          dotypos.createReservation.mockImplementationOnce(() =>
            Effect.fail(dotyposUnavailable("createReservation"))
          );
          await openPage().holdFailure(tried);
          const made = await openPage().holdForAttempt(request({ sessionId }));
          if (made.kind !== "created") throw new Error("Expected a booking");
          await setPaymentState(made.reservationId, "pending");

          expect(await openPage().holdFailure(tried)).toMatchObject({
            _tag: "CheckoutAttemptBookedError",
            orderId: made.reservationId,
            payment: "pending",
          });
          expect(
            (await rowsOf(author)).filter(
              ({ reservationState }) => reservationState === "held"
            )
          ).toHaveLength(1);
        });

        test("replaces an unpaid hold another tab left", async () => {
          const { dotypos, openPage, orders, request } = await openBooking();

          expect(await openPage().holdForAttempt(request())).toMatchObject({
            kind: "created",
            earlierBookingReleased: true,
          });

          expect(await orders()).toEqual([
            ["cancelled", "not_started"],
            ["held", "not_started"],
          ]);
          expect(
            await dotypos
              .listActiveReservationsOverlapping()
              .pipe(Effect.runPromise)
          ).toHaveLength(1);
        });

        test("keeps an unpaid hold for somebody else", async () => {
          const { openPage, orders, request } = await openBooking();

          await openPage().holdForAttempt(
            request({ customer: syntheticDotyposCustomerId() })
          );

          expect(await orders()).toEqual([
            ["held", "not_started"],
            ["held", "not_started"],
          ]);
        });

        test.each([1, 2, 3])(
          "ends with one order when two tabs book at once (run %i)",
          async () => {
            const { author, firstId, openPage, orders, request } =
              await openBooking();
            await setPaymentState(firstId, "failed");
            const holds = openPage();
            // Booking runs in the account's section. A Team Table's capacity
            // section includes it, so that one is entered by the hold itself.
            const inSection =
              kind === "table"
                ? <A, E, R>(tab: Effect.Effect<A, E, R>) => tab
                : WorkspaceLockSections.customerAccount(author);

            const outcomes = await Effect.all(
              [request(), request()].map((tab) =>
                inSection(holds.hold(tab)).pipe(Effect.result)
              ),
              { concurrency: "unbounded" }
            ).pipe(
              Effect.provide(
                WorkspaceDatabaseAdvisoryLock.makeLayer(postgres.databasePool)
              ),
              Effect.runPromise
            );

            expect(outcomes.filter(Result.isSuccess)).not.toBeEmpty();
            expect(
              (await orders()).filter(([state]) => state === "held")
            ).toHaveLength(1);
          }
        );

        test("books another time without asking", async () => {
          const { firstId, openPage, orders, request } = await openBooking();
          await setPaymentState(firstId, "pending");

          expect(
            await openPage().holdForAttempt(request({ reservation: elsewhen }))
          ).toMatchObject({ kind: "created" });
          expect(await orders()).toHaveLength(2);
        });

        test.each(["failed", "cancelled", "expired"] as const)(
          "books again after an order whose payment %s",
          async (paymentState) => {
            const { firstId, openPage, orders, request } = await openBooking();
            await setPaymentState(firstId, paymentState);

            expect(await openPage().holdForAttempt(request())).toMatchObject({
              kind: "created",
            });
            expect(await orders()).toEqual([
              ["cancelled", paymentState],
              ["held", "not_started"],
            ]);
          }
        );

        test.each(["pending", "paid"] as const)(
          "tells another customer nothing about the %s booking",
          async (paymentState) => {
            const { firstId, openPage, request } = await openBooking();
            await setPaymentState(firstId, paymentState);
            const other = await newAuthor();

            expect(
              await openPage().holdForAttempt(
                request({
                  author: other,
                  ownBookingChoice: { besides: firstId },
                })
              )
            ).toMatchObject({ kind: "created" });
          }
        );

        test("says when only their own booking is in the way", async () => {
          const { firstId, openPage, orders, request } = await openBooking();
          await setPaymentState(firstId, "pending");
          const other = await newAuthor();
          const full = () =>
            openPage({
              ensureAvailable: mock(() =>
                Effect.fail(
                  new WorkspaceTableUnavailableError({ reservation: visit })
                )
              ),
              teamPlan: () => Effect.succeed(undefined),
            });

          expect(
            await full().holdFailure(
              request({ ownBookingChoice: { besides: firstId } })
            )
          ).toMatchObject({
            _tag: "CheckoutAttemptBookedError",
            orderId: firstId,
            payment: "pending",
            noOtherPlace: true,
          });
          expect(
            (
              await full().holdFailure(
                request({
                  author: other,
                  ownBookingChoice: { besides: firstId },
                })
              )
            )._tag
          ).toBe("WorkspaceTableUnavailableError");
          expect(await orders()).toEqual([["held", "pending"]]);
        });
      }
    );

    test("books a second Open Space day beside an overnight stay", async () => {
      const author = await newAuthor();
      const dotypos = makeDotypos();
      const holds = makeHolds({ dotypos });
      const overnight = decodeOrder({ date: "2099-06-09", stay: "overnight" });
      const stay = await holds.holdForAttempt(
        holdRequest({
          author,
          reservation: overnight,
          ownBookingChoice: {},
        })
      );
      if (stay.kind !== "created") throw new Error("Expected a booking");
      await setPaymentState(stay.reservationId, "pending");

      expect(
        await holds.holdForAttempt(
          holdRequest({ author, ownBookingChoice: {} })
        )
      ).toMatchObject({ kind: "created" });
      expect(
        await holds.holdForAttempt(
          holdRequest({
            author,
            reservation: decodeOrder({ entryTier: "reserved-desk" }),
            ownBookingChoice: {},
          })
        )
      ).toMatchObject({ kind: "created" });
    });

    describe("when money arrived late for the booking being replaced", () => {
      /** Dotypos with a memory: which bookings it holds, and their status. */
      const makeLiveDotypos = () => {
        const dotypos = makeDotypos();
        const statuses = new Map<string, DotyposReservationStatus>();
        dotypos.createReservation.mockImplementation((input) =>
          Effect.sync(() => {
            const id = `dotypos-hold-${crypto.randomUUID()}`;
            statuses.set(id, input.status);
            return dotyposCreatedReservationFixture(id, input);
          })
        );
        dotypos.cancelReservation.mockImplementation((id) =>
          Effect.sync(() => {
            statuses.set(id, "CANCELLED");
          })
        );
        dotypos.getReservationStatus.mockImplementation((id) =>
          Effect.sync(() => requireValue(statuses.get(id), "Dotypos booking"))
        );
        return {
          dotypos,
          /** The bookings that still take up a spot. */
          spots: () =>
            [...statuses].flatMap(([id, status]) =>
              status === "CANCELLED" ? [] : [id]
            ),
        };
      };

      /** The real recovery, over the same database and the same Dotypos. */
      const makeRecovery = (dotypos: Dotypos) => {
        const repositories = Layer.mergeAll(
          LatePaymentRecoveryRepository.Default,
          WorkspaceReservationRepository.Default
        ).pipe(Layer.provide(postgres.layer));
        const layer = LatePaymentRecoveryService.Default.pipe(
          Layer.provide(unusedTeamTableHolds),
          Layer.provide(UnpaidHoldRelease.Default),
          Layer.provide(
            Layer.mergeAll(
              repositories,
              latePaymentMoneyAnswering(),
              WorkspaceDatabaseAdvisoryLock.makeLayer(postgres.databasePool),
              Layer.mock(DotyposService, {
                createReservation: dotypos.createReservation,
                ...holdReleaseDotypos(dotypos),
                listActiveReservationsOverlapping: () => Effect.succeed([]),
              }),
              Layer.mock(AccountingDocumentSnapshots, {
                find: () => Effect.succeed(makeCoworkInvoiceDocument("en-US")),
              }),
              Layer.mock(WorkspaceAvailabilityService, {
                ensureAvailable: () => Effect.void,
              }),
              WorkspaceTableAssignmentServiceMock({
                assignTableId: () =>
                  Effect.succeed(DotyposTableIdSchema.make("table-id")),
              }),
              Layer.mock(ReservationFulfillment, { run: () => Effect.void })
            )
          )
        );
        return (paymentAttemptId: PaymentAttemptId) =>
          LatePaymentRecoveryService.pipe(
            Effect.flatMap((service) => service.recover({ paymentAttemptId })),
            Effect.provide(layer)
          );
      };

      /** Lets the queue's next delivery take over an unfinished recovery. */
      const letRecoveryRetry = (paymentAttemptId: PaymentAttemptId) =>
        postgres.db
          .update(latePaymentRecoveries)
          .set({ claimedAt: Temporal.Now.instant().subtract({ hours: 1 }) })
          .where(eq(latePaymentRecoveries.paymentAttemptId, paymentAttemptId))
          .pipe(Effect.runPromise);

      /** Too close to its deadline for the recovery to keep the hold. */
      const bringCloseToDeadline = (id: WorkspaceReservationId) =>
        postgres.db
          .update(workspaceReservations)
          .set({
            reservationHoldExpiresAt: Temporal.Now.instant().add({
              seconds: 1,
            }),
          })
          .where(eq(workspaceReservations.id, id))
          .pipe(Effect.runPromise);

      const paymentOf = async (paymentAttemptId: PaymentAttemptId) => {
        const [attempt] = await postgres.db
          .select()
          .from(paymentAttempts)
          .where(eq(paymentAttempts.id, paymentAttemptId))
          .pipe(Effect.runPromise);
        const [recovery] = await postgres.db
          .select()
          .from(latePaymentRecoveries)
          .where(eq(latePaymentRecoveries.paymentAttemptId, paymentAttemptId))
          .pipe(Effect.runPromise);
        return {
          attempt: requireValue(attempt),
          recovery: requireValue(recovery),
        };
      };

      /** A held booking whose ended payment then received its money. */
      const bookWithLateMoney = async (
        ended: "failed" | "expired" = "failed",
        agent?: BookingAgent["Service"]
      ) => {
        const author = await newAuthor();
        const { dotypos, spots } = makeLiveDotypos();
        const holds = makeHolds({ dotypos });
        const session = {
          author,
          sessionId: newSessionId(),
          customer: syntheticDotyposCustomerId(),
        };
        await holds.holdForAttempt(
          holdRequest({ ...session, ...(agent && { agent }) })
        );
        const [first] = await rowsOf(author);
        const previous = requireValue(first, "previous hold");
        const payment = await receiveLatePayment(previous.id, ended);
        return {
          author,
          dotypos,
          ensureAvailable: holds.ensureAvailable,
          spots,
          previous,
          payment,
          edit: () => holds.hold(holdRequest(session)),
          recover: () => makeRecovery(dotypos)(payment),
        };
      };
      type LateBooking = Pick<
        Awaited<ReturnType<typeof bookWithLateMoney>>,
        "author" | "spots" | "previous" | "payment" | "recover"
      >;

      /**
       * The edited booking took the place of the first: the first one's money
       * goes back whole and once, and only the edited booking keeps a spot,
       * still to pay unless it lapsed.
       */
      const expectReplacedAndRefunded = async (
        booking: LateBooking,
        edited: "open" | "lapsed" = "open"
      ) => {
        const { author, payment, previous, recover, spots } = booking;
        const replacement = requireValue((await rowsOf(author)).at(-1));
        const expectOutcome = async () => {
          expect(await rowOf(previous.id)).toMatchObject({
            reservationState: "cancelled",
            paymentState: "paid",
          });
          expect(replacement.id).not.toBe(previous.id);
          expect(await rowOf(replacement.id)).toMatchObject({
            reservationState: edited === "open" ? "held" : "cancelled",
            paymentState: "not_started",
            activePaymentAttemptId: null,
          });
          // Only cleanup, which these tests leave out, cancels a lapsed hold.
          expect(spots()).toEqual([
            requireValue(replacement.dotyposReservationId),
          ]);
          const { attempt, recovery } = await paymentOf(payment);
          expect(attempt).toMatchObject({
            state: "paid",
            refundState: "required",
            amountValue: 29_000,
            refundTargetValue: null,
            refundedAmountValue: null,
          });
          expect(recovery).toMatchObject({
            state: "refund_required",
            failureCode: "late_payment_newer_reservation",
            recoveredDotyposReservationId: null,
          });
        };
        await expectOutcome();

        // A repeated delivery changes nothing.
        expect(await recover().pipe(Effect.runPromise)).toBe("refund_required");
        await expectOutcome();
      };

      /** The late money bought the first booking, which an edit leaves alone. */
      const expectKeptAndPaid = async (booking: LateBooking) => {
        const { author, payment, previous, spots } = booking;
        const replacement = requireValue((await rowsOf(author)).at(-1));
        const kept = requireValue(await rowOf(previous.id));
        expect(kept).toMatchObject({ paymentState: "paid" });
        expect(["held", "confirmed"]).toContain(kept.reservationState);
        expect(replacement.id).not.toBe(previous.id);
        expect(replacement).toMatchObject({
          reservationState: "held",
          paymentState: "not_started",
        });
        expect(spots().toSorted()).toEqual(
          [
            requireValue(kept.dotyposReservationId),
            requireValue(replacement.dotyposReservationId),
          ].toSorted()
        );
        const { attempt, recovery } = await paymentOf(payment);
        expect(attempt).toMatchObject({
          state: "paid",
          refundState: "not_required",
        });
        expect(recovery.state).toBe("recovered");
      };

      test.each(["failed", "expired"] as const)(
        "replaces a booking whose payment %s, then refunds its money",
        async (ended) => {
          const booking = await bookWithLateMoney(ended);

          await booking.edit().pipe(Effect.runPromise);
          expect(await booking.recover().pipe(Effect.runPromise)).toBe(
            "refund_required"
          );

          await expectReplacedAndRefunded(booking);
        }
      );

      test("leaves a booking alone once its late money paid for it", async () => {
        const booking = await bookWithLateMoney();

        expect(await booking.recover().pipe(Effect.runPromise)).toBe(
          "recovered"
        );
        await booking.edit().pipe(Effect.runPromise);

        await expectKeptAndPaid(booking);
      });

      test("refunds the money when the whole edit runs inside its recovery", async () => {
        const booking = await bookWithLateMoney();
        const { dotypos, edit } = booking;
        const readStatus = requireValue(
          dotypos.getReservationStatus.getMockImplementation()
        );
        // The recovery saw an open hold and no newer booking by now.
        dotypos.getReservationStatus.mockImplementationOnce((id) =>
          readStatus(id).pipe(Effect.tap(() => edit().pipe(Effect.orDie)))
        );

        // The hold is gone, so it books again, and finds the edited booking.
        expect(await booking.recover().pipe(Effect.runPromise)).toBe(
          "refund_required"
        );

        await expectReplacedAndRefunded(booking);
      });

      test("refunds the money when its recovery runs while the edit cancels the hold", async () => {
        const booking = await bookWithLateMoney();
        const { dotypos, edit, payment, recover } = booking;
        const cancel = requireValue(
          dotypos.cancelReservation.getMockImplementation()
        );
        const recoveries: unknown[] = [];
        dotypos.cancelReservation.mockImplementationOnce((id) =>
          recover().pipe(
            Effect.result,
            Effect.tap((result) =>
              Effect.sync(() => recoveries.push(result._tag))
            ),
            Effect.andThen(cancel(id))
          )
        );

        await edit().pipe(Effect.runPromise);
        expect(recoveries).toEqual(["Failure"]);
        await letRecoveryRetry(payment);
        expect(await recover().pipe(Effect.runPromise)).toBe("refund_required");

        await expectReplacedAndRefunded(booking);
      });

      test("refunds the money when the edit arrives while its recovery books again", async () => {
        const booking = await bookWithLateMoney();
        const { dotypos, edit, previous } = booking;
        await bringCloseToDeadline(previous.id);
        const create = requireValue(
          dotypos.createReservation.getMockImplementation()
        );
        dotypos.createReservation.mockImplementationOnce((input) =>
          create(input).pipe(Effect.tap(() => edit().pipe(Effect.orDie)))
        );

        expect(await booking.recover().pipe(Effect.runPromise)).toBe(
          "refund_required"
        );

        await expectReplacedAndRefunded(booking);
      });

      test.each([1, 2, 3, 4, 5])(
        "never keeps the money without a spot when both start at once (run %i)",
        async () => {
          const booking = await bookWithLateMoney();
          const { edit, payment, recover } = booking;

          const [, recovered] = await Effect.all(
            [edit(), recover().pipe(Effect.result)],
            { concurrency: "unbounded" }
          ).pipe(Effect.runPromise);
          if (recovered._tag === "Failure") {
            await letRecoveryRetry(payment);
            await recover().pipe(Effect.runPromise);
          }

          const { recovery } = await paymentOf(payment);
          await (recovery.state === "recovered"
            ? expectKeptAndPaid(booking)
            : expectReplacedAndRefunded(booking));
        }
      );

      test("refunds the money when Dotypos refuses to cancel the replaced hold", async () => {
        const booking = await bookWithLateMoney();
        const { dotypos, edit } = booking;
        dotypos.cancelReservation.mockImplementationOnce(() =>
          Effect.fail(dotyposUnavailable("cancelReservation"))
        );

        // The edited booking moves to a checkout session of its own.
        await edit().pipe(Effect.runPromise);
        expect(await booking.recover().pipe(Effect.runPromise)).toBe(
          "refund_required"
        );

        await expectReplacedAndRefunded(booking);
      });

      test("refunds the money when the edited booking lapses unpaid first", async () => {
        const booking = await bookWithLateMoney();
        const { author, edit, previous, recover } = booking;
        await edit().pipe(Effect.runPromise);
        await postgres.db
          .update(workspaceReservations)
          .set({
            reservationState: "cancelled",
            cancellationCause: "hold_expired",
            reservationCancelledAt: Temporal.Now.instant(),
          })
          .where(
            and(
              eq(workspaceReservations.authorAccountId, author),
              ne(workspaceReservations.id, previous.id)
            )
          )
          .pipe(Effect.runPromise);

        expect(await recover().pipe(Effect.runPromise)).toBe("refund_required");

        await expectReplacedAndRefunded(booking, "lapsed");
      });

      test("refunds the money of a website edit of an agent's booking when Dotypos refuses to cancel the hold", async () => {
        const booking = await bookWithLateMoney(
          "failed",
          agentOf("https://agent.example/client", "first")
        );
        booking.dotypos.cancelReservation.mockImplementationOnce(() =>
          Effect.fail(dotyposUnavailable("cancelReservation"))
        );

        await booking.edit().pipe(Effect.runPromise);
        expect(await booking.recover().pipe(Effect.runPromise)).toBe(
          "refund_required"
        );

        await expectReplacedAndRefunded(booking);
      });

      describe("beside a separate booking of the same customer", () => {
        const bookSeparately = async (booking: {
          readonly author: CustomerAccountId;
          readonly dotypos: Dotypos;
        }) => {
          const separate = await makeHolds({
            dotypos: booking.dotypos,
          }).holdForAttempt(holdRequest({ author: booking.author }));
          if (separate.kind !== "created") throw new Error("Expected a hold");
          return separate.reservationId;
        };

        test.each([true, false])(
          "refunds a booking whose edit failed and touches no other (separate booking: %s)",
          async (hasSeparate) => {
            const booking = await bookWithLateMoney();
            const { edit, ensureAvailable, payment, previous, recover, spots } =
              booking;
            const separate = hasSeparate
              ? await bookSeparately(booking)
              : undefined;
            const before = separate && (await rowOf(separate));
            ensureAvailable.mockImplementationOnce(() =>
              Effect.fail(
                new WorkspaceTableUnavailableError({
                  date: "2099-06-10",
                  reservation: { kind: "cowork", entryTier: "open-space" },
                })
              )
            );
            await edit().pipe(Effect.flip, Effect.runPromise);

            expect(await recover().pipe(Effect.runPromise)).toBe(
              "refund_required"
            );

            expect(await rowOf(previous.id)).toMatchObject({
              reservationState: "cancelled",
              cancellationCause: "checkout_superseded",
              paymentState: "paid",
            });
            expect((await paymentOf(payment)).attempt.refundState).toBe(
              "required"
            );
            expect(separate && (await rowOf(separate))).toEqual(before);
            expect(spots()).toEqual(
              before ? [requireValue(before.dotyposReservationId)] : []
            );
          }
        );

        test("recovers a booking nobody edited", async () => {
          const booking = await bookWithLateMoney();
          await bookSeparately(booking);

          expect(await booking.recover().pipe(Effect.runPromise)).toBe(
            "recovered"
          );

          await expectKeptAndPaid(booking);
        });
      });

      test("replaces a booking whose earlier try was already refunded in full", async () => {
        const { author, dotypos, edit, payment, previous, spots } =
          await bookWithLateMoney();
        const newer = paymentAttemptIdSchema.make(
          `attempt-${crypto.randomUUID()}`
        );
        await postgres.db
          .insert(paymentAttempts)
          .values({
            id: newer,
            workspaceReservationId: previous.id,
            orderId: standaloneReservationOrderId(previous.id),
            provider: "nexi",
            providerOrderId: `order-${crypto.randomUUID()}`,
            state: "failed",
            failureCode: "nexi_payment_failed",
            amountValue: 29_000,
            amountExponent: 2,
            currency: "CZK",
          })
          .pipe(Effect.runPromise);
        await postgres.db
          .update(workspaceReservations)
          .set({ activePaymentAttemptId: newer })
          .where(eq(workspaceReservations.id, previous.id))
          .pipe(Effect.runPromise);
        expect(
          await makeRecovery(dotypos)(payment).pipe(Effect.runPromise)
        ).toBe("refund_required");
        await postgres.db
          .update(paymentAttempts)
          .set({
            refundState: "refunded",
            refundedAmountValue: 29_000,
            refundedAt: Temporal.Now.instant(),
          })
          .where(eq(paymentAttempts.id, payment))
          .pipe(Effect.runPromise);

        await edit().pipe(Effect.runPromise);

        const replacement = requireValue((await rowsOf(author)).at(-1));
        expect(await rowOf(previous.id)).toMatchObject({
          reservationState: "cancelled",
          paymentState: "failed",
        });
        expect(replacement).toMatchObject({
          reservationState: "held",
          paymentState: "not_started",
          checkoutSessionKey: previous.checkoutSessionKey,
        });
        expect(spots()).toEqual([
          requireValue(replacement.dotyposReservationId),
        ]);
        expect((await paymentOf(payment)).attempt).toMatchObject({
          refundState: "refunded",
          refundedAmountValue: 29_000,
        });
      });

      describe("by a customer agent in another checkout session", () => {
        const agentBooking = async () => {
          const author = await newAuthor();
          const { dotypos, spots } = makeLiveDotypos();
          const holds = makeHolds({ dotypos });
          const session = {
            author,
            sessionId: newSessionId(),
            customer: syntheticDotyposCustomerId(),
          };
          const book = async (selection: string) => {
            const hold = await holds.holdForAttempt(
              holdRequest({
                ...session,
                agent: agentOf("https://agent.example/client", selection),
              })
            );
            if (hold.kind !== "created") throw new Error("Expected a new hold");
            return hold.reservationId;
          };
          // A paid booking in the agent's session moves the next ones out.
          const paid = await book("paid");
          await setPaymentState(paid, "paid");
          const paidSpot = (await rowOf(paid))?.dotyposReservationId;
          const previous = requireValue(await rowOf(await book("rotated")));
          const payment = await receiveLatePayment(previous.id, "failed");
          return {
            dotypos,
            author,
            previous,
            payment,
            spots: () => spots().filter((id) => id !== paidSpot),
            edit: () => book("next"),
            recover: () => makeRecovery(dotypos)(payment),
          };
        };

        test("refunds the replaced booking's money", async () => {
          const booking = await agentBooking();

          await booking.edit();
          expect(await booking.recover().pipe(Effect.runPromise)).toBe(
            "refund_required"
          );

          await expectReplacedAndRefunded(booking);
        });

        test("refunds the money when the edit arrives while its recovery books again", async () => {
          const booking = await agentBooking();
          const { dotypos, edit, previous, recover } = booking;
          await bringCloseToDeadline(previous.id);
          const create = requireValue(
            dotypos.createReservation.getMockImplementation()
          );
          dotypos.createReservation.mockImplementationOnce((input) =>
            create(input).pipe(Effect.tap(() => Effect.promise(edit)))
          );

          expect(await recover().pipe(Effect.runPromise)).toBe(
            "refund_required"
          );

          await expectReplacedAndRefunded(booking);
        });

        test("leaves the booking alone once its late money paid for it", async () => {
          const booking = await agentBooking();

          expect(await booking.recover().pipe(Effect.runPromise)).toBe(
            "recovered"
          );
          await booking.edit();

          await expectKeptAndPaid(booking);
        });
      });
    });

    describe("for a customer agent", () => {
      test("reuses the hold of an identical repeat, anchored at its booking instant", async () => {
        const author = await newAuthor();
        const holds = makeHolds();
        const agent = agentOf("https://agent.example/client", "selection");
        const sessionId = newSessionId();
        // Whole milliseconds, which Postgres stores exactly.
        const bookedAt = Temporal.Instant.fromEpochMilliseconds(Date.now());
        const first = holdRequest({ author, sessionId, agent, bookedAt });

        const created = await holds.holdForAttempt(first);
        const repeat = await holds.holdForAttempt(
          holdRequest({
            author,
            sessionId,
            agent,
            customer: first.booking.customer,
          })
        );

        const rows = await rowsOf(author);
        expect(rows).toHaveLength(1);
        expect(created).toMatchObject({
          kind: "created",
          reservationId: requireValue(rows[0]).id,
        });
        expect(repeat).toMatchObject({
          kind: "reused",
          reservation: { id: requireValue(rows[0]).id },
          checkoutSessionId: sessionId,
        });
        expect(rows[0]).toMatchObject({
          agentClientId: agent.clientId,
          agentSelectionKey: agent.selectionKey,
        });
        // An agent hold lasts one Pay-state lifetime from its booking instant.
        expect(rows[0]?.reservationHoldExpiresAt).toEqual(
          bookedAt.add({ milliseconds: payStateDefaultTtlMilliseconds })
        );
        expect(holds.dotypos.createReservation).toHaveBeenCalledTimes(1);
      });

      test("keeps a repeat's reservation whose payment is pending", async () => {
        const author = await newAuthor();
        const holds = makeHolds();
        const agent = agentOf("https://agent.example/client", "selection");
        const sessionId = newSessionId();
        const first = holdRequest({ author, sessionId, agent });
        await holds.holdForAttempt(first);
        const [held] = await rowsOf(author);
        await setPaymentState(requireValue(held).id, "pending");

        const repeat = await holds.holdForAttempt(
          holdRequest({
            author,
            sessionId,
            agent,
            customer: first.booking.customer,
          })
        );

        expect(repeat).toMatchObject({
          kind: "payment_pending",
          reservation: { id: requireValue(held).id },
          checkoutSessionId: sessionId,
        });
        expect(await rowsOf(author)).toHaveLength(1);
        expect(holds.dotypos.createReservation).toHaveBeenCalledTimes(1);
        expect(holds.dotypos.cancelReservation).not.toHaveBeenCalled();
      });

      test("cancels only the same client's hold in a rotated session before holding a new selection", async () => {
        const author = await newAuthor();
        const otherAuthor = await newAuthor();
        const holds = makeHolds();
        const clientId = "https://agent.example/client";
        const sessionId = newSessionId();
        const customer = syntheticDotyposCustomerId();
        const book = (request: HoldRequest) => holds.holdForAttempt(request);
        const idOf = (hold: Awaited<ReturnType<typeof book>>) =>
          hold.kind === "created" ? hold.reservationId : undefined;

        // The agent session holds a paid booking, so the client's next
        // selection is held in a rotated session.
        const paid = idOf(
          await book(
            holdRequest({
              author,
              sessionId,
              customer,
              agent: agentOf(clientId, "paid"),
            })
          )
        );
        await setPaymentState(requireValue(paid), "paid");
        const rotated = await book(
          holdRequest({
            author,
            sessionId,
            customer,
            agent: agentOf(clientId, "rotated"),
          })
        );
        expect(rotated.kind).toBe("created");
        expect(rotated).not.toMatchObject({ checkoutSessionId: sessionId });
        // Holds the new selection must leave alone: another client's, and
        // the same client's for another account.
        const otherClients = idOf(
          await book(
            holdRequest({
              author,
              customer,
              agent: agentOf("https://other-agent.example/client", "other"),
            })
          )
        );
        const otherAccounts = idOf(
          await book(
            holdRequest({
              author: otherAuthor,
              agent: agentOf(clientId, "other-account"),
            })
          )
        );
        const rotatedRow = await rowOf(requireValue(idOf(rotated)));
        holds.dotypos.cancelReservation.mockClear();

        const next = await book(
          holdRequest({
            author,
            sessionId,
            customer,
            agent: agentOf(clientId, "next"),
          })
        );

        expect(next.kind).toBe("created");
        expect(holds.dotypos.cancelReservation.mock.calls).toEqual([
          [requireValue(requireValue(rotatedRow).dotyposReservationId)],
        ]);
        expect(await rowOf(requireValue(idOf(rotated)))).toMatchObject({
          reservationState: "cancelled",
        });
        for (const kept of [otherClients, otherAccounts]) {
          expect(await rowOf(requireValue(kept))).toMatchObject({
            reservationState: "held",
          });
        }
        expect(await rowOf(requireValue(paid))).toMatchObject({
          reservationState: "held",
          paymentState: "paid",
        });
      });

      test("tells the agent when a taken selection cost the client's rotated hold", async () => {
        const author = await newAuthor();
        const holds = makeHolds();
        const clientId = "https://agent.example/client";
        const sessionId = newSessionId();
        const customer = syntheticDotyposCustomerId();
        const request = (selection: string) =>
          holdRequest({
            author,
            sessionId,
            customer,
            agent: agentOf(clientId, selection),
          });
        const paid = await holds.holdForAttempt(request("paid"));
        if (paid.kind !== "created") throw new Error("Expected a hold");
        await setPaymentState(paid.reservationId, "paid");
        await holds.holdForAttempt(request("rotated"));
        holds.ensureAvailable.mockImplementationOnce(() =>
          Effect.fail(
            new WorkspaceTableUnavailableError({
              date: "2099-06-10",
              reservation: { kind: "cowork", entryTier: "open-space" },
            })
          )
        );

        expect(await holds.holdFailure(request("next"))).toMatchObject({
          _tag: "WorkspaceTableUnavailableError",
          earlierBookingReleased: true,
        });
        expect(
          (await rowsOf(author)).filter(
            ({ reservationState }) => reservationState === "held"
          )
        ).toHaveLength(1);
      });

      test("supersedes the client's previous selection in its session", async () => {
        const author = await newAuthor();
        const holds = makeHolds();
        const clientId = "https://agent.example/client";
        const sessionId = newSessionId();
        const customer = syntheticDotyposCustomerId();
        await holds.holdForAttempt(
          holdRequest({
            author,
            sessionId,
            customer,
            agent: agentOf(clientId, "previous"),
          })
        );
        const [previous] = await rowsOf(author);

        const hold = await holds.holdForAttempt(
          holdRequest({
            author,
            sessionId,
            customer,
            agent: agentOf(clientId, "next"),
          })
        );

        const replacement = (await rowsOf(author)).find(
          (row) => row.id !== requireValue(previous).id
        );
        expect(hold).toEqual({
          kind: "created",
          reservationId: requireValue(replacement).id,
          checkoutSessionId: sessionId,
          reservationHoldExpiresAt: expect.any(Temporal.Instant),
          earlierBookingReleased: true,
        });
        expectStoredHoldDeadline(hold, replacement);
        expect(replacement?.checkoutSessionKey).toBe(
          requireValue(previous).checkoutSessionKey
        );
        expect(await rowOf(requireValue(previous).id)).toMatchObject({
          reservationState: "cancelled",
        });
        expect(holds.dotypos.cancelReservation.mock.calls).toEqual([
          [requireValue(requireValue(previous).dotyposReservationId)],
        ]);
      });

      test("keeps one hold for the client after Dotypos refused a selection", async () => {
        const author = await newAuthor();
        const holds = makeHolds();
        const clientId = "https://agent.example/client";
        const sessionId = newSessionId();
        const customer = syntheticDotyposCustomerId();
        const requestFor = (selection: string) => {
          const agent = agentOf(clientId, selection);
          return () => holdRequest({ author, sessionId, customer, agent });
        };
        const refuseNext = () =>
          holds.dotypos.createReservation.mockImplementationOnce(() =>
            Effect.fail(dotyposUnavailable("createReservation"))
          );
        const heldNow = async () =>
          (await rowsOf(author)).filter(
            ({ reservationState }) => reservationState === "held"
          );
        const first = requestFor("first");
        const second = requestFor("second");
        refuseNext();
        await holds.holdFailure(first());
        refuseNext();
        await holds.holdFailure(second());

        expect(await holds.holdForAttempt(requestFor("third")())).toMatchObject(
          { kind: "created" }
        );
        expect(await heldNow()).toHaveLength(1);

        // Back to a selection whose draft waits in a session of its own.
        const back = second();
        expect(await holds.holdForAttempt(back)).toMatchObject({
          kind: "created",
          earlierBookingReleased: true,
        });
        expect(await heldNow()).toEqual([
          expect.objectContaining({
            agentSelectionKey: back.booking.agent?.selectionKey,
          }),
        ]);
      });

      test("books a request again after a profile edit when Dotypos refused it in a rotated session", async () => {
        const author = await newAuthor();
        const holds = makeHolds();
        const sessionId = newSessionId();
        const agent = agentOf("https://agent.example/client", "selection");
        const paid = await holds.holdForAttempt(
          holdRequest({
            author,
            sessionId,
            agent: agentOf("https://agent.example/client", "paid"),
          })
        );
        await setPaymentState(
          paid.kind === "created" ? paid.reservationId : "",
          "paid"
        );
        holds.dotypos.createReservation.mockImplementationOnce(() =>
          Effect.fail(dotyposUnavailable("createReservation"))
        );
        await holds.holdFailure(holdRequest({ author, sessionId, agent }));

        const hold = await holds.holdForAttempt(
          holdRequest({
            author,
            sessionId,
            agent,
            reservation: { ...reservation, name: "Edited Name" },
          })
        );

        expect(hold.kind).toBe("created");
        expect(
          (await rowsOf(author)).map((row) => row.reservationState)
        ).toEqual(["held", "hold_expired", "held"]);
      });

      test("holds a new selection when cancelling the client's rotated hold fails", async () => {
        const author = await newAuthor();
        const holds = makeHolds();
        const clientId = "https://agent.example/client";
        const sessionId = newSessionId();
        const customer = syntheticDotyposCustomerId();
        const book = (selection: string) =>
          holds.holdForAttempt(
            holdRequest({
              author,
              sessionId,
              customer,
              agent: agentOf(clientId, selection),
            })
          );
        const paid = await book("paid");
        await setPaymentState(
          paid.kind === "created" ? paid.reservationId : "",
          "paid"
        );
        const rotated = await book("rotated");
        holds.dotypos.cancelReservation.mockImplementationOnce(() =>
          Effect.fail(dotyposUnavailable("cancelReservation"))
        );

        const next = await book("next");

        expect(next.kind).toBe("created");
        expect(
          await rowOf(rotated.kind === "created" ? rotated.reservationId : "")
        ).toMatchObject({
          reservationState: "cancellation_failed",
          failureCode: "checkout_supersession_cancel_failed",
        });
        expect(await rowsOf(author)).toHaveLength(3);
      });
    });
  }
);
