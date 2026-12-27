import "@/shared/polyfills/temporal";
import { NoReservationInvitees } from "@/features/reservation-invitees/backend/reservation-invitees.test-utils";
import "@/shared/testing/workspace-test-env";

import { describe, expect, mock, test } from "bun:test";
import { DotyposService, DotyposUnavailable } from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import { unpaidOutcomeColumns } from "@deskohub/workspace-backend/features/checkout/backend/payment/unpaid-outcome";
import type { WorkspaceReservation } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Duration, Effect, Fiber, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import { checkoutStatusTraits } from "@/features/checkout/checkout-status-kind";
import { InviteeEmail } from "@/features/office/office-people";
import { AdvisoryAvailabilityInventory } from "@/features/reservation/backend/availability-inventory";
import { ReservationRecords } from "@/features/reservation/backend/reservation-records";
import { SeatingMapReleaseGate } from "@/features/reservation/backend/seating-map-release-gate";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { ReservationInvitees } from "@/features/reservation-invitees/backend/reservation-invitees.service";
import { reservationInviteeIdSchema } from "@/features/reservation-invitees/reservation-invitee";
import { ReviewSandboxMock } from "@/features/review-accounts/backend/review-sandbox.service.mock";
import { LatePaymentVerificationService } from "../payment/late-payment-verification.service";
import type {
  IProviderPaymentFinalizationService,
  ProviderPaymentFinalizationResult,
  ProviderPaymentFinalizationService as ProviderPaymentFinalizationServiceType,
} from "../payment/provider-payment-finalization.service";
import { LatePaymentRecoveryRepository } from "../repositories/late-payment-recovery.repository";
import { QrPaymentRepository } from "../repositories/qr-payment.repository";
import {
  observePaymentPagesAs,
  testReservationPaymentWindow,
} from "./payment-page-provider-status.test-utils";

const reviewSandboxLayer = ReviewSandboxMock({
  status: () => Effect.succeed(Option.none()),
  isOrderOf: () => Effect.succeed(false),
});

/** These checkouts never received a late payment. */
const noLatePaymentLayer = () =>
  Layer.mergeAll(
    Layer.mock(LatePaymentRecoveryRepository, {
      findLatestByWorkspaceReservationId: mock(() => Effect.succeed(null)),
    }),
    Layer.mock(LatePaymentVerificationService, {
      startRecoveryIfSettled: mock(() =>
        Effect.succeed("not_applicable" as const)
      ),
    })
  );

const testInstant = (value = "2026-06-01T10:00:00Z") =>
  Temporal.Instant.from(value);

const makeReservation = <Overrides extends object>(overrides?: Overrides) => ({
  id: "0198c1a2-cc76-7c23-83b3-0a10457ef2cb",
  checkoutSessionKey: "session-key",
  checkoutAttemptKey: "attempt-key",
  correlationId: "correlation-id",
  dotyposCustomerId: "customer-id",
  dotyposReservationId: "dotypos-reservation-id",
  reservationDetails: {
    kind: "cowork",
    entryTier: "profi",
    coffee: true,
    monitorOption: "2x27-qhd",
  },
  productTier: "profi",
  productCoffee: true,
  productMonitorOption: "2x27-qhd",
  locale: "en-US",
  reservationState: "held",
  reservationHoldExpiresAt: testInstant("2099-06-20T10:00:00.000Z"),
  reservationHoldExpiredAt: null,
  reservationCreatedAt: testInstant("2026-06-01T10:00:00.000Z"),
  reservationCancelledAt: null,
  paidAt: null,
  fulfillmentState: "not_started",
  fulfilledAt: null,
  fulfillmentFailedAt: null,
  reservationConfirmedAt: null,
  paymentState: "pending",
  activePaymentAttemptId: "attempt-provider-return",
  failureCode: null,
  fulfillmentFailureCode: null,
  fulfillmentEmailFailed: false,
  holdOutcome: null,
  createdAt: testInstant(),
  updatedAt: testInstant(),
  ...overrides,
});

const makePaymentAttempt = <Overrides extends object>(
  overrides?: Overrides
) => ({
  id: "attempt-provider-return",
  workspaceReservationId: "0198c1a2-cc76-7c23-83b3-0a10457ef2cb",
  provider: "nexi",
  providerOrderId: "provider-order-id",
  securityToken: null,
  state: "paid",
  amount: {
    value: 55_000,
    exponent: 2,
    currency: "CZK",
  },
  providerRedirectUrl: null,
  lastWebhookEventId: null,
  lastProviderOperationId: null,
  lastProviderStatus: null,
  unpaidOutcome: null,
  failureCode: null,
  createdAt: testInstant(),
  updatedAt: testInstant(),
  ...overrides,
});

const makeDotypos = <Overrides extends object>(overrides?: Overrides) => ({
  getReservationWithoutCustomer: mock(() =>
    Effect.succeed({
      id: "dotypos-reservation-id",
      _customerId: "customer-id",
      startDate: "2026-06-20T00:00:00.000+02:00",
      endDate: "2026-06-21T00:00:00.000+02:00",
      seats: "1",
      status: "CONFIRMED",
    })
  ),
  getCustomer: mock(() => Effect.succeed(Option.some({ id: "customer-id" }))),
  getTables: mock(() => Effect.succeed([])),
  ...overrides,
});

/** Serves the status page's table inventory from the mocked Dotypos tables. */
const dotyposLayer = (dotypos: ReturnType<typeof makeDotypos>) =>
  Layer.mergeAll(
    ReservationRecords.Provider.pipe(
      Layer.provideMerge(Layer.mock(DotyposService, dotypos))
    ),
    Layer.mock(AdvisoryAvailabilityInventory, {
      tables: Effect.suspend(() => dotypos.getTables()),
    })
  );

describe("CheckoutStatusService", () => {
  test("refreshes successful payment status before reading status", async () => {
    const { CheckoutStatusService } = await import("./checkout-status.service");
    const { ProviderPaymentFinalizationService } = await import(
      "../payment/provider-payment-finalization.service"
    );
    const { PaymentAttemptRepository } = await import(
      "../repositories/payment-attempt.repository"
    );
    const { WorkspaceReservationRepository } = await import(
      "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository"
    );

    const orderId = "0198c1a2-cc76-7c23-83b3-0a10457ef2cb";
    const finalizePendingProviderPayment = mock(() =>
      Effect.succeed("paid" as const)
    );
    const reservations = {
      isWithdrawn: () => Effect.succeed(false),
      findById: mock(() =>
        Effect.succeed(
          makeReservation({
            paymentState: "paid",
            fulfillmentState: "fulfilled",
          })
        )
      ),
    };
    const finalization: ProviderPaymentFinalizationServiceType = {
      finalizePendingProviderPayment,
    };
    const paymentAttempts = {
      findDisplayableForReservation: mock(() => Effect.succeed(null)),
    };

    const status = await Effect.gen(function* () {
      const service = yield* CheckoutStatusService;
      return yield* service.refreshStatus({
        orderId,
        returnOutcome: "success",
      });
    }).pipe(
      Effect.provide(
        CheckoutStatusService.Configured.pipe(
          Layer.provide(testReservationPaymentWindow()),
          Layer.provide(NoReservationInvitees),
          Layer.provide(observePaymentPagesAs("unknown").layer),
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderPaymentFinalizationService, finalization),
              Layer.mock(WorkspaceReservationRepository, reservations),
              Layer.mock(PaymentAttemptRepository, paymentAttempts),
              reviewSandboxLayer,
              dotyposLayer(makeDotypos()),
              noLatePaymentLayer(),
              SeatingMapReleaseGate.fromDecision(true)
            )
          )
        )
      ),
      Effect.runPromise
    );

    expect(finalizePendingProviderPayment).toHaveBeenCalledWith({
      orderId,
      verificationDeadline: Duration.seconds(40),
    });
    expect(status.status).toBe("fulfilled");
  });

  test("reports a review account's sandbox order the ledger doesn't hold, refreshed or not", async () => {
    const { CheckoutStatusService } = await import("./checkout-status.service");
    const { ProviderPaymentFinalizationService } = await import(
      "../payment/provider-payment-finalization.service"
    );
    const { PaymentAttemptRepository } = await import(
      "../repositories/payment-attempt.repository"
    );
    const { WorkspaceReservationRepository } = await import(
      "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository"
    );

    const orderId = "review-sample-order";
    const sandboxStatus = {
      kind: "meeting-room",
      orderId,
      returnOutcome: "unknown",
      status: "fulfilled",
      paymentStatus: "paid",
      fulfillmentStatus: "fulfilled",
      reviewSandbox: true,
    } as const;
    const sandboxLookup = mock(() =>
      Effect.succeed(Option.some(sandboxStatus))
    );
    // A sample has no order of its own, so no provider payment to finalize.
    const finalizePendingProviderPayment = mock(() => Effect.die("not used"));

    const statuses = await Effect.gen(function* () {
      const service = yield* CheckoutStatusService;
      const lookup = { orderId, returnOutcome: "unknown" } as const;
      return [
        yield* service.getStatus(lookup),
        yield* service.refreshStatus(lookup),
      ];
    }).pipe(
      Effect.provide(
        CheckoutStatusService.Configured.pipe(
          Layer.provide(testReservationPaymentWindow()),
          Layer.provide(NoReservationInvitees),
          Layer.provide(observePaymentPagesAs("unknown").layer),
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderPaymentFinalizationService, {
                finalizePendingProviderPayment,
              }),
              Layer.mock(WorkspaceReservationRepository, {
                isWithdrawn: () => Effect.succeed(false),
                findById: mock(() => Effect.succeed(null)),
              }),
              Layer.mock(PaymentAttemptRepository, {}),
              ReviewSandboxMock({ status: sandboxLookup }),
              dotyposLayer(makeDotypos()),
              noLatePaymentLayer(),
              SeatingMapReleaseGate.fromDecision(true)
            )
          )
        )
      ),
      Effect.runPromise
    );

    expect(statuses).toEqual([sandboxStatus, sandboxStatus]);
    expect(sandboxLookup).toHaveBeenCalledWith({
      orderId,
      returnOutcome: "unknown",
    });
    expect(finalizePendingProviderPayment).not.toHaveBeenCalled();
  });

  test("renders the stored status without late-payment recovery after refresh finds terminal payment", async () => {
    const { CheckoutStatusService } = await import("./checkout-status.service");
    const { ProviderPaymentFinalizationService } = await import(
      "../payment/provider-payment-finalization.service"
    );
    const { PaymentAttemptRepository } = await import(
      "../repositories/payment-attempt.repository"
    );
    const { WorkspaceReservationRepository } = await import(
      "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository"
    );

    const orderId = "0198c1a2-cc76-7c23-83b3-0a10457ef2cb";
    const startRecoveryIfSettled = mock(() =>
      Effect.succeed("not_applicable" as const)
    );
    const finalization: ProviderPaymentFinalizationServiceType = {
      finalizePendingProviderPayment: mock(() =>
        Effect.succeed("terminal" as const)
      ),
    };
    const reservations = {
      isWithdrawn: () => Effect.succeed(false),
      findById: mock(() => Effect.succeed(makeReservation())),
    };
    const paymentAttempts = {
      findDisplayableForReservation: mock(() => Effect.succeed(null)),
      // A just-created provider order is inside its abandonment window.
      findById: mock(() =>
        Effect.succeed(
          makePaymentAttempt({
            state: "pending",
            providerOrderCreatedAt: Temporal.Now.instant(),
          })
        )
      ),
    };

    const status = await Effect.gen(function* () {
      const service = yield* CheckoutStatusService;
      return yield* service.refreshStatus({
        orderId,
        returnOutcome: "cancelled",
      });
    }).pipe(
      Effect.provide(
        CheckoutStatusService.Configured.pipe(
          Layer.provide(testReservationPaymentWindow()),
          Layer.provide(NoReservationInvitees),
          Layer.provide(observePaymentPagesAs("unknown").layer),
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderPaymentFinalizationService, finalization),
              Layer.mock(WorkspaceReservationRepository, reservations),
              Layer.mock(PaymentAttemptRepository, paymentAttempts),
              reviewSandboxLayer,
              dotyposLayer(makeDotypos()),
              Layer.mock(LatePaymentRecoveryRepository, {
                findLatestByWorkspaceReservationId: mock(() =>
                  Effect.succeed(null)
                ),
              }),
              Layer.mock(LatePaymentVerificationService, {
                startRecoveryIfSettled,
              }),
              SeatingMapReleaseGate.fromDecision(true)
            )
          )
        )
      ),
      Effect.runPromise
    );

    expect(reservations.findById).toHaveBeenCalledTimes(1);
    expect(startRecoveryIfSettled).not.toHaveBeenCalled();
    expect(status.status).toBe("pending");
  });

  test("reconstructs an internal zero-total fulfilled reservation without PII", async () => {
    const { CheckoutStatusService } = await import("./checkout-status.service");
    const { ProviderPaymentFinalizationService } = await import(
      "../payment/provider-payment-finalization.service"
    );
    const { WorkspaceReservationRepository } = await import(
      "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository"
    );
    const { PaymentAttemptRepository } = await import(
      "../repositories/payment-attempt.repository"
    );

    const reservations = {
      isWithdrawn: () => Effect.succeed(false),
      findById: mock(() =>
        Effect.succeed(
          makeReservation({
            paymentState: "paid",
            fulfillmentState: "fulfilled",
          })
        )
      ),
    };
    const paymentAttempts = {
      findDisplayableForReservation: mock(() =>
        Effect.succeed(
          makePaymentAttempt({
            provider: "internal",
            providerOrderId: null,
            amount: {
              value: 0,
              exponent: 2,
              currency: "CZK",
            },
          })
        )
      ),
    };
    const finalization: ProviderPaymentFinalizationServiceType = {
      finalizePendingProviderPayment: mock(() => Effect.die("not used")),
    };
    let failTableLookup = false;
    const getTables = mock(() =>
      failTableLookup
        ? Effect.fail(new Error("Dotypos table lookup failed"))
        : Effect.succeed([
            {
              _cloudId: "cloud-id",
              display: true,
              enabled: true,
              id: "assigned-table",
              name: "Desk 1",
              locationName: "Main room",
              tags: ["tier:profi"],
            },
            {
              _cloudId: "cloud-id",
              display: true,
              enabled: true,
              id: "neighbor-table",
              name: "Desk 2",
              locationName: "Main room",
              tags: ["tier:profi"],
            },
            {
              _cloudId: "cloud-id",
              display: true,
              enabled: true,
              id: "other-room-table",
              name: "Desk 3",
              locationName: "Quiet room",
              tags: ["tier:profi"],
            },
          ])
    );
    const dotypos = makeDotypos({
      getReservationWithoutCustomer: mock(() =>
        Effect.succeed({
          id: "dotypos-reservation-id",
          _customerId: "customer-id",
          _tableId: "assigned-table",
          startDate: "2026-06-19T22:00:00.000Z",
          endDate: "2026-06-20T22:00:00.000Z",
          seats: "1",
          status: "CONFIRMED",
        })
      ),
      getTables,
    });

    const loadStatus = (seatingMapEnabled: boolean) =>
      Effect.gen(function* () {
        const service = yield* CheckoutStatusService;
        return yield* service.getStatus({
          orderId: "0198c1a2-cc76-7c23-83b3-0a10457ef2cb",
          returnOutcome: "success",
        });
      }).pipe(
        Effect.provide(
          CheckoutStatusService.Configured.pipe(
            Layer.provide(testReservationPaymentWindow()),
            Layer.provide(NoReservationInvitees),
            Layer.provide(observePaymentPagesAs("unknown").layer),
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(ProviderPaymentFinalizationService, finalization),
                Layer.mock(WorkspaceReservationRepository, reservations),
                Layer.mock(PaymentAttemptRepository, paymentAttempts),
                reviewSandboxLayer,
                dotyposLayer(dotypos),
                noLatePaymentLayer(),
                SeatingMapReleaseGate.fromDecision(seatingMapEnabled)
              )
            )
          )
        ),
        Effect.runPromise
      );

    const status = await loadStatus(true);
    expect(status).not.toHaveProperty("supportContactPrefill");

    expect(status).toMatchObject({
      kind: "cowork",
      status: "fulfilled",
      table: { mode: "assigned", name: "Desk 1" },
      summary: {
        kind: "cowork",
        entryTier: "profi",
        coffee: true,
        monitorOption: "2x27-qhd",
        price: { value: 0, exponent: 2, currency: "CZK" },
      },
      tableMap: {
        assignedTableId: "assigned-table",
        roomName: "Main room",
      },
    });
    expect(status.summary?.reservedFrom.toString()).toBe(
      "2026-06-19T22:00:00Z"
    );
    expect(status.summary?.reservedUntil.toString()).toBe(
      "2026-06-20T22:00:00Z"
    );
    expect(status.tableMap?.tables.map((table) => table.id)).toEqual([
      "assigned-table",
      "neighbor-table",
    ]);
    expect(JSON.stringify(status)).not.toContain("email");
    expect(JSON.stringify(status)).not.toContain("phone");
    expect(JSON.stringify(status)).not.toContain("message");
    expect(paymentAttempts.findDisplayableForReservation).toHaveBeenCalledWith({
      workspaceReservationId: "0198c1a2-cc76-7c23-83b3-0a10457ef2cb",
      activePaymentAttemptId: "attempt-provider-return",
      paymentState: "paid",
    });

    const statusWithoutSeatingMap = await loadStatus(false);

    expect(statusWithoutSeatingMap.summary).toEqual(status.summary);
    expect(statusWithoutSeatingMap.table).toEqual({
      mode: "assigned",
      name: "Desk 1",
    });
    expect(statusWithoutSeatingMap.tableMap).toBeUndefined();
    expect(getTables).toHaveBeenCalledTimes(2);

    failTableLookup = true;
    const statusWithoutTables = await loadStatus(true);

    expect(statusWithoutTables.summary).toEqual(status.summary);
    expect(statusWithoutTables.table).toEqual({
      mode: "assigned",
      name: "assigned-table",
    });
    expect(statusWithoutTables.tableMap).toBeUndefined();
    expect(getTables).toHaveBeenCalledTimes(3);
  });

  test("uses the Open Space table list with overlapping Team Tables removed", async () => {
    const { CheckoutStatusService } = await import("./checkout-status.service");
    const { ProviderPaymentFinalizationService } = await import(
      "../payment/provider-payment-finalization.service"
    );
    const { WorkspaceReservationRepository } = await import(
      "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository"
    );
    const { PaymentAttemptRepository } = await import(
      "../repositories/payment-attempt.repository"
    );

    const reservations = {
      isWithdrawn: () => Effect.succeed(false),
      findById: mock(() =>
        Effect.succeed(
          makeReservation({
            reservationDetails: {
              kind: "cowork",
              entryTier: "open-space",
              coffee: false,
            },
            productTier: "open-space",
            productCoffee: false,
            productMonitorOption: null,
            paymentState: "paid",
            fulfillmentState: "fulfilled",
          })
        )
      ),
      selectTeamTableDotyposReservationIds: () =>
        Effect.succeed(["synthetic-team-booking"]),
      selectExpiredHoldDotyposReservationIds: () => Effect.succeed([]),
    };
    const paymentAttempts = {
      findDisplayableForReservation: mock(() =>
        Effect.succeed(makePaymentAttempt())
      ),
    };
    const finalization: ProviderPaymentFinalizationServiceType = {
      finalizePendingProviderPayment: mock(() => Effect.die("not used")),
    };
    let overlapAvailable = true;
    const dotypos = makeDotypos({
      getReservationWithoutCustomer: mock(() =>
        Effect.succeed({
          id: "dotypos-reservation-id",
          _customerId: "customer-id",
          _tableId: "assigned-only-table-id",
          startDate: "2026-06-19T22:00:00.000Z",
          endDate: "2026-06-20T22:00:00.000Z",
          seats: "1",
          status: "CONFIRMED",
        })
      ),
      listActiveReservationsOverlapping: () =>
        overlapAvailable
          ? Effect.succeed([
              {
                _cloudId: "cloud-id",
                _branchId: "branch-id",
                id: "synthetic-team-booking",
                _tableId: "open-space-12",
                status: "CONFIRMED",
                startDate: "2026-06-20T08:00:00.000Z",
                endDate: "2026-06-20T10:00:00.000Z",
              },
            ])
          : Effect.fail(
              new DotyposUnavailable({
                operation: "listActiveReservationsOverlapping",
                reason: "timeout",
              })
            ),
      getTables: mock(() =>
        Effect.succeed([
          {
            _cloudId: "cloud-id",
            display: true,
            enabled: true,
            id: "open-space-12",
            name: "12",
            seats: "1",
            tags: ["cowork:open-space"],
          },
          {
            _cloudId: "cloud-id",
            display: true,
            enabled: true,
            id: "open-space-10",
            name: "10",
            seats: "1",
            tags: ["cowork:open-space"],
          },
          {
            _cloudId: "cloud-id",
            display: true,
            enabled: true,
            id: "open-space-11",
            name: "11",
            seats: "1",
            tags: ["cowork:open-space"],
          },
          {
            _cloudId: "cloud-id",
            display: true,
            enabled: true,
            id: "open-space-9",
            name: "9",
            seats: "1",
            tags: ["cowork:open-space"],
          },
          {
            _cloudId: "cloud-id",
            display: true,
            enabled: true,
            id: "open-space-15",
            name: "15",
            seats: "1",
            tags: ["cowork:open-space"],
          },
          {
            _cloudId: "cloud-id",
            display: true,
            enabled: true,
            id: "open-space-16",
            name: "16",
            seats: "1",
            tags: ["cowork:open-space"],
          },
          {
            _cloudId: "cloud-id",
            display: true,
            enabled: true,
            id: "assigned-only-table-id",
            name: "Assigned-only sentinel",
            seats: "1",
            tags: ["cowork:reserved-desk"],
          },
          {
            _cloudId: "cloud-id",
            display: true,
            enabled: true,
            id: "monitored-open-space",
            name: "Monitored sentinel",
            seats: "1",
            tags: ["cowork:open-space", "monitor:2x27-qhd"],
          },
        ])
      ),
    });

    const loadStatus = () =>
      Effect.gen(function* () {
        const service = yield* CheckoutStatusService;
        return yield* service.getStatus({
          orderId: "0198c1a2-cc76-7c23-83b3-0a10457ef2cb",
          returnOutcome: "success",
        });
      }).pipe(
        Effect.provide(
          CheckoutStatusService.Configured.pipe(
            Layer.provide(testReservationPaymentWindow()),
            Layer.provide(NoReservationInvitees),
            Layer.provide(observePaymentPagesAs("unknown").layer),
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(ProviderPaymentFinalizationService, finalization),
                Layer.mock(WorkspaceReservationRepository, reservations),
                Layer.mock(PaymentAttemptRepository, paymentAttempts),
                reviewSandboxLayer,
                dotyposLayer(dotypos),
                noLatePaymentLayer(),
                SeatingMapReleaseGate.fromDecision(false)
              )
            )
          )
        ),
        Effect.runPromise
      );

    const status = await loadStatus();
    expect(status).toMatchObject({
      kind: "cowork",
      status: "fulfilled",
      table: { mode: "shared", name: "9-11, 15, 16" },
      summary: {
        kind: "cowork",
        entryTier: "open-space",
        coffee: false,
      },
    });
    expect(status.table?.name).not.toContain("Assigned-only sentinel");
    expect(status.table?.name).not.toContain("Monitored sentinel");

    overlapAvailable = false;
    const degraded = await loadStatus();
    expect(degraded).toMatchObject({
      status: status.status,
      summary: status.summary,
    });
    expect(degraded.table).toBeUndefined();
  });

  const getMeetingRoomStatus = async ({
    reservationDetails,
    startDate,
  }: {
    readonly reservationDetails: {
      readonly kind: "meeting-room";
      readonly earlySetup?: boolean;
    };
    readonly startDate: string;
  }) => {
    const { CheckoutStatusService } = await import("./checkout-status.service");
    const { ProviderPaymentFinalizationService } = await import(
      "../payment/provider-payment-finalization.service"
    );
    const { WorkspaceReservationRepository } = await import(
      "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository"
    );
    const { PaymentAttemptRepository } = await import(
      "../repositories/payment-attempt.repository"
    );

    const reservations = {
      isWithdrawn: () => Effect.succeed(false),
      findById: mock(() =>
        Effect.succeed(
          makeReservation({
            reservationDetails,
            productTier: null,
            productCoffee: false,
            productMonitorOption: null,
            paymentState: "paid",
            fulfillmentState: "fulfilled",
          })
        )
      ),
    };
    const paymentAttempts = {
      findDisplayableForReservation: mock(() =>
        Effect.succeed(makePaymentAttempt())
      ),
    };
    const finalization: ProviderPaymentFinalizationServiceType = {
      finalizePendingProviderPayment: mock(() => Effect.die("not used")),
    };
    const dotypos = makeDotypos({
      getReservationWithoutCustomer: mock(() =>
        Effect.succeed({
          id: "dotypos-reservation-id",
          _customerId: "customer-id",
          _tableId: "meeting-room-table",
          startDate,
          endDate: "2026-06-20T11:00:00.000Z",
          seats: "12",
          status: "CONFIRMED",
        })
      ),
      getTables: mock(() =>
        Effect.succeed([
          {
            _cloudId: "cloud-id",
            display: true,
            enabled: true,
            id: "meeting-room-table",
            name: "Meeting room",
            locationName: "Meeting room",
            tags: ["reservation:meeting-room"],
          },
        ])
      ),
    });

    return await Effect.gen(function* () {
      const service = yield* CheckoutStatusService;
      return yield* service.getStatus({
        orderId: "0198c1a2-cc76-7c23-83b3-0a10457ef2cb",
        returnOutcome: "success",
      });
    }).pipe(
      Effect.provide(
        CheckoutStatusService.Configured.pipe(
          Layer.provide(testReservationPaymentWindow()),
          Layer.provide(NoReservationInvitees),
          Layer.provide(observePaymentPagesAs("unknown").layer),
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderPaymentFinalizationService, finalization),
              Layer.mock(WorkspaceReservationRepository, reservations),
              Layer.mock(PaymentAttemptRepository, paymentAttempts),
              reviewSandboxLayer,
              dotyposLayer(dotypos),
              noLatePaymentLayer(),
              SeatingMapReleaseGate.fromDecision(true)
            )
          )
        )
      ),
      Effect.runPromise
    );
  };

  test("reconstructs meeting-room timing from Dotypos", async () => {
    const status = await getMeetingRoomStatus({
      reservationDetails: { kind: "meeting-room" },
      startDate: "2026-06-20T07:00:00.000Z",
    });

    expect(status).toMatchObject({
      kind: "meeting-room",
      status: "fulfilled",
      summary: {
        kind: "meeting-room",
        price: { value: 55_000, exponent: 2, currency: "CZK" },
      },
      tableMap: {
        assignedTableId: "meeting-room-table",
        roomName: "Meeting room",
      },
    });
    expect(status.summary?.reservedFrom.toString()).toBe(
      "2026-06-20T07:00:00Z"
    );
    expect(status.summary?.reservedUntil.toString()).toBe(
      "2026-06-20T11:00:00Z"
    );
    expect(JSON.stringify(status)).not.toContain("customer-access-code");
    expect(status.summary).not.toHaveProperty("setupFrom");
  });

  test("reports the booked time and setup start of an early-setup meeting room", async () => {
    const status = await getMeetingRoomStatus({
      reservationDetails: { kind: "meeting-room", earlySetup: true },
      startDate: "2026-06-20T06:45:00.000Z",
    });

    expect(status.kind).toBe("meeting-room");
    const summary = status.kind === "meeting-room" ? status.summary : undefined;
    expect(summary?.reservedFrom.toString()).toBe("2026-06-20T07:00:00Z");
    expect(summary?.reservedUntil.toString()).toBe("2026-06-20T11:00:00Z");
    expect(summary?.setupFrom?.toString()).toBe("2026-06-20T06:45:00Z");
    expect(summary?.earlySetup).toBe(true);
  });

  test("reports the booked time of an early-setup meeting room", async () => {
    const status = await getMeetingRoomStatus({
      reservationDetails: { kind: "meeting-room", earlySetup: true },
      startDate: "2026-06-20T06:45:00.000Z",
    });

    expect(status.kind).toBe("meeting-room");
    const summary = status.kind === "meeting-room" ? status.summary : undefined;
    expect(summary?.reservedFrom.toString()).toBe("2026-06-20T07:00:00Z");
    expect(summary?.reservedUntil.toString()).toBe("2026-06-20T11:00:00Z");
    expect(summary?.earlySetup).toBe(true);
  });

  test.each([
    ["office", "readable", "3", 3],
    ["office", "unreadable", "abc", undefined],
    ["table", "readable", "4", 4],
    ["table", "unreadable", "abc", 4],
  ] as const)(
    "reconstructs %s dates and seats with %s Dotypos seats",
    async (kind, _readability, seats, expectedSeats) => {
      const { CheckoutStatusService } = await import(
        "./checkout-status.service"
      );
      const { ProviderPaymentFinalizationService } = await import(
        "../payment/provider-payment-finalization.service"
      );
      const { WorkspaceReservationRepository } = await import(
        "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository"
      );
      const { PaymentAttemptRepository } = await import(
        "../repositories/payment-attempt.repository"
      );

      const reservations = {
        isWithdrawn: () => Effect.succeed(false),
        findById: mock(() =>
          Effect.succeed(
            makeReservation({
              reservationDetails:
                kind === "table"
                  ? { kind, seats: 4, durationMinutes: 45 }
                  : { kind },
              productTier: null,
              productCoffee: false,
              productMonitorOption: null,
              paymentState: "paid",
              fulfillmentState: "fulfilled",
            })
          )
        ),
      };
      const paymentAttempts = {
        findDisplayableForReservation: mock(() =>
          Effect.succeed(makePaymentAttempt())
        ),
      };
      const finalization: ProviderPaymentFinalizationServiceType = {
        finalizePendingProviderPayment: mock(() => Effect.die("not used")),
      };
      const startsAt =
        kind === "table" ? "2026-06-12T09:15:00Z" : "2026-06-11T22:00:00Z";
      const endsAt =
        kind === "table" ? "2026-06-12T10:00:00Z" : "2026-06-14T22:00:00Z";
      const dotypos = makeDotypos({
        getReservationWithoutCustomer: mock(() =>
          Effect.succeed({
            id: "dotypos-reservation-id",
            _customerId: "customer-id",
            _tableId: `${kind}-table`,
            startDate: startsAt,
            endDate: endsAt,
            seats,
            status: "CONFIRMED",
          })
        ),
      });

      const status = await Effect.gen(function* () {
        const service = yield* CheckoutStatusService;
        return yield* service.getStatus({
          orderId: "0198c1a2-cc76-7c23-83b3-0a10457ef2cb",
          returnOutcome: "success",
        });
      }).pipe(
        Effect.provide(
          CheckoutStatusService.Configured.pipe(
            Layer.provide(testReservationPaymentWindow()),
            Layer.provide(NoReservationInvitees),
            Layer.provide(observePaymentPagesAs("unknown").layer),
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(ProviderPaymentFinalizationService, finalization),
                Layer.mock(WorkspaceReservationRepository, reservations),
                Layer.mock(PaymentAttemptRepository, paymentAttempts),
                reviewSandboxLayer,
                dotyposLayer(dotypos),
                noLatePaymentLayer(),
                SeatingMapReleaseGate.fromDecision(false)
              )
            )
          )
        ),
        Effect.runPromise
      );

      expect(status.kind).toBe(kind);
      if (expectedSeats === undefined) {
        expect(status.summary).toBeUndefined();
        return;
      }
      expect(status).toMatchObject({
        kind,
        status: "fulfilled",
        summary: {
          kind,
          seats: expectedSeats,
          price: { value: 55_000, exponent: 2, currency: "CZK" },
        },
      });
      expect(status.summary?.reservedFrom.toString()).toBe(startsAt);
      expect(status.summary?.reservedUntil.toString()).toBe(endsAt);
    }
  );

  describe("a paid reservation whose fulfillment has not completed", () => {
    const paidAt = testInstant("2026-06-01T10:00:00.000Z");

    const makeContactDotypos = () =>
      makeDotypos({
        getCustomer: mock(() =>
          Effect.succeed(
            Option.some({
              id: "customer-id",
              firstName: "Ada",
              lastName: "Lovelace",
              email: testEmailAddress("ada"),
            })
          )
        ),
      });

    const getPaidStatus = async (
      now: Temporal.Instant,
      overrides: Partial<
        Omit<ReturnType<typeof makeReservation>, "reservationDetails">
      > &
        Pick<
          Partial<WorkspaceReservation>,
          "reservationDetails" | "officeContactAttends"
        > = {},
      {
        dotypos = makeContactDotypos(),
        includeSupportContact,
        provider = observePaymentPagesAs("unknown"),
        refreshedAs,
        invitees = NoReservationInvitees,
        webAuthorized,
        sharedWindowExpiresAt,
        sharedWindowCard,
        onProviderRefresh,
        accessUpdateFailed = false,
        withdrawn = false,
      }: {
        /** Whether the customer withdrew from the booking online. */
        readonly withdrawn?: boolean;
        /** Whether a finished booking's new access details are not getting through. */
        readonly accessUpdateFailed?: boolean;
        readonly dotypos?: ReturnType<typeof makeDotypos>;
        readonly includeSupportContact?: boolean;
        readonly sharedWindowExpiresAt?: Temporal.Instant;
        /** The card payment offered beside the QR code. */
        readonly sharedWindowCard?: ReturnType<typeof makePaymentAttempt>;
        readonly onProviderRefresh?: (
          input: Parameters<
            IProviderPaymentFinalizationService["finalizePendingProviderPayment"]
          >[0]
        ) => void;
        /** What the provider's order shows when the status asks. */
        readonly provider?: ReturnType<typeof observePaymentPagesAs>;
        /** Refreshes first, with this finalization result, instead of a plain lookup. */
        readonly refreshedAs?: ProviderPaymentFinalizationResult;
        readonly invitees?: Layer.Layer<ReservationInvitees>;
        readonly webAuthorized?: boolean;
      } = {}
    ) => {
      const { CheckoutStatusService } = await import(
        "./checkout-status.service"
      );
      const { ProviderPaymentFinalizationService } = await import(
        "../payment/provider-payment-finalization.service"
      );
      const { WorkspaceReservationRepository } = await import(
        "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository"
      );
      const { PaymentAttemptRepository } = await import(
        "../repositories/payment-attempt.repository"
      );

      return Effect.gen(function* () {
        yield* TestClock.setTime(now.epochMilliseconds);
        const service = yield* CheckoutStatusService;
        if (webAuthorized !== undefined) {
          const { loadCheckoutStatusPage } = yield* Effect.promise(
            () => import("./checkout-status-page.server")
          );
          return yield* loadCheckoutStatusPage(
            service,
            {
              isAuthorized: ({ permission }) =>
                Effect.succeed(permission === "view-status" && webAuthorized),
              authorizeViewer: () =>
                Effect.die("the status route needs status access"),
            },
            {
              orderId: workspaceReservationIdSchema.make(
                "0198c1a2-cc76-7c23-83b3-0a10457ef2cb"
              ),
              returnOutcome: "success",
              locale: "en-US",
              requestHeaders: new Headers(),
            }
          );
        }
        const lookup = {
          orderId: "0198c1a2-cc76-7c23-83b3-0a10457ef2cb",
          returnOutcome: "success",
          ...(includeSupportContact !== undefined && { includeSupportContact }),
        } as const;
        return yield* refreshedAs
          ? service.refreshStatus(lookup)
          : service.getStatus(lookup);
      }).pipe(
        Effect.provide(
          CheckoutStatusService.Configured.pipe(
            Layer.provide(
              testReservationPaymentWindow(
                sharedWindowExpiresAt,
                sharedWindowCard
              )
            ),
            Layer.provide(invitees),
            Layer.provide(provider.layer),
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(ProviderPaymentFinalizationService, {
                  finalizePendingProviderPayment: mock((input) => {
                    onProviderRefresh?.(input);
                    return refreshedAs
                      ? Effect.succeed(refreshedAs)
                      : Effect.die("not used");
                  }),
                }),
                Layer.mock(WorkspaceReservationRepository, {
                  isAccessUpdateFailed: () =>
                    Effect.succeed(accessUpdateFailed),
                  isWithdrawn: () => Effect.succeed(withdrawn),
                  findById: mock(() =>
                    Effect.succeed(
                      makeReservation({
                        reservationState: "confirmed",
                        reservationConfirmedAt: paidAt,
                        paymentState: "paid",
                        paidAt,
                        fulfillmentState: "awaiting_delivery",
                        activeCustomerEmailDeliveryId: "delivery-id",
                        ...overrides,
                      })
                    )
                  ),
                }),
                Layer.mock(PaymentAttemptRepository, {
                  findDisplayableForReservation: mock(() =>
                    Effect.succeed(makePaymentAttempt())
                  ),
                  findById: mock(() =>
                    Effect.succeed(
                      makePaymentAttempt({
                        state: "pending",
                        providerOrderCreatedAt: paidAt,
                        providerRedirectUrl: "https://sandbox.example/hpp/page",
                        securityToken: "security-token",
                      })
                    )
                  ),
                }),
                reviewSandboxLayer,
                dotyposLayer(dotypos),
                noLatePaymentLayer(),
                SeatingMapReleaseGate.fromDecision(false)
              )
            )
          )
        ),
        Effect.provide(TestClock.layer()),
        Effect.runPromise
      );
    };

    test("tells the customer where the confirmation went while delivery is recent", async () => {
      const status = await getPaidStatus(paidAt.add({ minutes: 2 }));

      expect(status).toMatchObject({
        status: "paid_awaiting_delivery",
        supportContactPrefill: { email: testEmailAddress("ada") },
      });
    });

    test.each([
      ["not_started", false, "not_started"],
      ["processing", false, "processing"],
      ["awaiting_delivery", false, "awaiting_delivery"],
      ["failed", false, "failed"],
      ["not_started", true, "failed"],
      ["awaiting_delivery", true, "failed"],
    ] as const)(
      "keeps a delivered booking confirmed and reachable for support while its new access details are %p (not getting through: %p)",
      async (fulfillmentState, accessUpdateFailed, fulfillmentStatus) => {
        const status = await getPaidStatus(
          paidAt.add({ hours: 24 }),
          { fulfillmentState, fulfilledAt: paidAt },
          { accessUpdateFailed }
        );

        expect(status).toMatchObject({
          status: "fulfilled",
          fulfillmentStatus,
          supportContactPrefill: { email: testEmailAddress("ada") },
        });
      }
    );

    test.each([
      ["confirmed", "awaiting_delivery", null],
      ["confirmed", "fulfilled", paidAt],
      ["cancelling", "fulfilled", paidAt],
      ["cancellation_failed", "fulfilled", paidAt],
    ] as const)(
      "shows a booking the customer withdrew from as cancelled while it is %s with its confirmation %s",
      async (reservationState, fulfillmentState, fulfilledAt) => {
        const status = await getPaidStatus(
          paidAt.add({ hours: 24 }),
          { reservationState, fulfillmentState, fulfilledAt },
          { withdrawn: true }
        );

        expect(status).toMatchObject({ status: "reservation_cancelled" });
      }
    );

    test.each([
      ["held", "pending", null],
      ["cancelled", "cancelled", "customer_withdrawal"],
    ] as const)(
      "shows a %s booking with its payment %s as cancelled once its Entry pack is withdrawn",
      async (reservationState, paymentState, cancellationCause) => {
        const status = await getPaidStatus(
          paidAt,
          {
            reservationState,
            paymentState,
            cancellationCause,
            paidAt: null,
            fulfillmentState: "not_started",
            activeCustomerEmailDeliveryId: null,
          },
          { withdrawn: cancellationCause === null }
        );

        expect(status).toMatchObject({ status: "reservation_cancelled" });
      }
    );

    test("shows a booking its withdrawn Entry pack is cancelling as cancelled", async () => {
      const status = await getPaidStatus(paidAt.add({ hours: 24 }), {
        reservationState: "cancellation_failed",
        cancellationCause: "customer_withdrawal",
        fulfillmentState: "fulfilled",
        fulfilledAt: paidAt,
      });

      expect(status).toMatchObject({ status: "reservation_cancelled" });
    });

    test("leaves the contact lookup out once the access details are delivered", async () => {
      const status = await getPaidStatus(paidAt.add({ hours: 24 }), {
        fulfillmentState: "fulfilled",
        fulfilledAt: paidAt,
      });

      expect(status).toMatchObject({ status: "fulfilled" });
      expect(status).not.toHaveProperty("supportContactPrefill");
    });

    test.each([
      ["confirmed", "CONFIRMED", true],
      ["confirmed", "CANCELLED", false],
      ["cancelled", "CONFIRMED", false],
    ] as const)(
      "returns office people and contact without a summary (%s / %s)",
      async (reservationState, providerStatus, resendable) => {
        const base = makeDotypos();
        const dotypos = makeContactDotypos();
        dotypos.getReservationWithoutCustomer.mockImplementation(() =>
          base.getReservationWithoutCustomer().pipe(
            Effect.map((record) => ({
              ...record,
              status: providerStatus,
              startDate: "unreadable",
            }))
          )
        );
        const email = InviteeEmail.make(
          testEmailAddress("status-office-guest")
        );
        const invitees = Layer.mock(ReservationInvitees, {
          findBookedPeople: ({ id }) =>
            Effect.succeed(
              Option.some({
                contactAttends: true,
                invitees: [
                  {
                    id: reservationInviteeIdSchema.make("office-guest"),
                    reservationId: id,
                    position: 0,
                    email,
                    lastInvitationSentAt: paidAt,
                    invitationSendCount: 1,
                  },
                ],
              })
            ),
        });
        const order = {
          id: workspaceReservationIdSchema.make(
            "0198c1a2-cc76-7c23-83b3-0a10457ef2cb"
          ),
          reservationDetails: { kind: "office", seats: 2 },
          officeContactAttends: true,
          reservationState,
          fulfillmentState: "fulfilled",
          fulfilledAt: paidAt,
        } as const satisfies Partial<WorkspaceReservation>;
        const afterVisit = paidAt.add({ hours: 24 * 60 });
        const status = await getPaidStatus(afterVisit, order, {
          dotypos,
          invitees,
          webAuthorized: true,
          refreshedAs: "terminal",
        });

        expect(status.summary).toBeUndefined();
        expect(status).toMatchObject({
          status: resendable ? "fulfilled" : "reservation_cancelled",
          supportContactPrefill: {
            name: "Ada Lovelace",
            email: testEmailAddress("ada"),
          },
          people: { resendable, invitees: [{ email }] },
        });
        dotypos.getCustomer.mockClear();
        const denied = await getPaidStatus(afterVisit, order, {
          dotypos,
          invitees,
          webAuthorized: false,
        });
        expect(denied).toMatchObject({ status: "not_found" });
        expect(denied).not.toHaveProperty("people");
        expect(denied).not.toHaveProperty("supportContactPrefill");
        const apiStatus = await getPaidStatus(afterVisit, order, {
          dotypos,
          invitees,
          includeSupportContact: false,
          refreshedAs: "terminal",
        });
        expect(apiStatus).not.toHaveProperty("supportContactPrefill");
        expect(apiStatus).toMatchObject({
          people: { resendable, invitees: [{ email }] },
        });
        expect(dotypos.getCustomer).not.toHaveBeenCalled();
      }
    );

    test.each([
      { offset: -1, contactAttends: true, seats: 3, canAdd: true },
      { offset: 0, contactAttends: true, seats: 3, canAdd: false },
      { offset: -1, contactAttends: true, seats: 2, canAdd: false },
      { offset: -1, contactAttends: false, seats: 2, canAdd: true },
    ])(
      "checks Team Table add eligibility at end offset $offset with $seats live seats and contact attending $contactAttends",
      async ({ offset, contactAttends, seats, canAdd }) => {
        const start = testInstant("2026-06-20T12:15:00Z");
        const end = testInstant("2026-06-20T12:45:00Z");
        const dotypos = makeDotypos({
          getReservationWithoutCustomer: mock(() =>
            Effect.succeed({
              id: "dotypos-reservation-id",
              _customerId: "customer-id",
              startDate: start.toString(),
              endDate: end.toString(),
              seats: String(seats),
              status: "CONFIRMED",
            })
          ),
        });
        const email = InviteeEmail.make(testEmailAddress("status-table-guest"));
        const invitees = Layer.mock(ReservationInvitees, {
          findBookedPeople: ({ id }) =>
            Effect.succeed(
              Option.some({
                contactAttends,
                invitees: [
                  {
                    id: reservationInviteeIdSchema.make("table-guest"),
                    reservationId: id,
                    position: 0,
                    email,
                    lastInvitationSentAt: paidAt,
                    invitationSendCount: 1,
                  },
                ],
              })
            ),
        });
        const status = await getPaidStatus(
          end.add({ milliseconds: offset }),
          {
            reservationDetails: {
              kind: "table",
              seats: 4,
              durationMinutes: 30,
            },
            officeContactAttends: contactAttends,
            reservationState: "confirmed",
            fulfillmentState: "fulfilled",
            fulfilledAt: paidAt,
          },
          { dotypos, invitees, webAuthorized: true, refreshedAs: "terminal" }
        );

        expect(status).toMatchObject({
          kind: "table",
          people: { contactAttends, resendable: true, invitees: [{ email }] },
        });
        if (status.status === "not_found" || status.kind !== "table") {
          throw new Error("Expected the Team Table status");
        }
        expect(status.inviteeAdditionEndsAt?.toString()).toBe(
          canAdd ? end.toString() : undefined
        );
      }
    );

    test("skips the contact read for a caller that never shows it", async () => {
      const dotypos = makeContactDotypos();

      const status = await getPaidStatus(
        paidAt.add({ minutes: 2 }),
        {},
        { dotypos, includeSupportContact: false }
      );

      expect(status).toMatchObject({
        status: "paid_awaiting_delivery",
      });
      expect(status).not.toHaveProperty("supportContactPrefill");
      expect(dotypos.getCustomer).not.toHaveBeenCalled();
    });

    // The reservation details may come from a shared snapshot taken before
    // the hold was confirmed; the status comes from the Workspace rows.
    test("reports a paid booking from Workspace rows even when its reservation details still say NEW", async () => {
      const dotypos = makeContactDotypos();
      dotypos.getReservationWithoutCustomer.mockImplementation(() =>
        Effect.succeed({
          id: "dotypos-reservation-id",
          _customerId: "customer-id",
          startDate: "2026-06-20T00:00:00.000+02:00",
          endDate: "2026-06-21T00:00:00.000+02:00",
          seats: "1",
          status: "NEW",
        })
      );

      const status = await getPaidStatus(
        paidAt.add({ minutes: 2 }),
        { fulfillmentState: "fulfilled", fulfilledAt: paidAt },
        { dotypos }
      );

      expect(status).toMatchObject({
        status: "fulfilled",
        paymentStatus: "paid",
        summary: { price: { value: 55_000 } },
      });
      expect(dotypos.getReservationWithoutCustomer).toHaveBeenCalledTimes(1);
    });

    test("does not call a reservation confirmed before Dotypos confirms it", async () => {
      const status = await getPaidStatus(paidAt.add({ minutes: 2 }), {
        reservationState: "confirming",
        reservationConfirmedAt: null,
        fulfillmentState: "processing",
        activeCustomerEmailDeliveryId: null,
      });

      expect(status).toMatchObject({ status: "paid_waiting_fulfillment" });
    });

    test("reports a fulfillment retry that outlasts the wait as delayed, with a support contact", async () => {
      // A retry after a failed send keeps that send as its generation marker.
      const status = await getPaidStatus(paidAt.add({ minutes: 30 }), {
        fulfillmentState: "processing",
        activeCustomerEmailDeliveryId: "failed-delivery-id",
      });

      expect(status).toMatchObject({
        status: "paid_fulfillment_delayed",
        supportContactPrefill: { email: testEmailAddress("ada") },
      });
    });

    const pendingPayment = {
      paymentState: "pending",
      paidAt: null,
      reservationState: "held",
      reservationConfirmedAt: null,
      fulfillmentState: "not_started",
      activeCustomerEmailDeliveryId: null,
    } as const;

    test("keeps a payment inside the provider abandonment window pending", async () => {
      const status = await getPaidStatus(
        paidAt.add({ minutes: 5 }),
        pendingPayment
      );

      expect(status).toMatchObject({ status: "pending" });
    });

    test.each([
      { card: "none", sharedWindowCard: undefined },
      { card: "ended", sharedWindowCard: { state: "failed" as const } },
    ])(
      "refreshes a QR order from Workspace alone when its card payment is $card",
      async ({ sharedWindowCard }) => {
        const onProviderRefresh = mock();
        const status = await getPaidStatus(
          paidAt.add({ minutes: 1 }),
          pendingPayment,
          {
            sharedWindowExpiresAt: paidAt.add({ minutes: 30 }),
            sharedWindowCard:
              sharedWindowCard && makePaymentAttempt(sharedWindowCard),
            refreshedAs: "awaiting_payment",
            webAuthorized: true,
            onProviderRefresh,
          }
        );
        expect(status).toMatchObject({ status: "pending" });
        expect(onProviderRefresh).not.toHaveBeenCalled();
      }
    );

    test("asks the provider about the open card payment of a QR order", async () => {
      const onProviderRefresh = mock();
      const card = makePaymentAttempt({
        id: "card-beside-qr",
        state: "pending" as const,
      });
      await getPaidStatus(paidAt.add({ minutes: 1 }), pendingPayment, {
        sharedWindowExpiresAt: paidAt.add({ minutes: 30 }),
        sharedWindowCard: card,
        refreshedAs: "paid",
        webAuthorized: true,
        onProviderRefresh,
      });

      expect(onProviderRefresh).toHaveBeenCalledTimes(1);
      expect(onProviderRefresh).toHaveBeenCalledWith(
        expect.objectContaining({ paymentAttemptId: "card-beside-qr" })
      );
    });

    test("never offers legacy card reopening at the shared cutoff even when the card page has no activity", async () => {
      const provider = observePaymentPagesAs("no_activity");
      const cutoff = paidAt.add({ minutes: 4 });
      const status = await getPaidStatus(cutoff, pendingPayment, {
        provider,
        sharedWindowExpiresAt: cutoff,
      });

      expect(status).toMatchObject({ status: "pending" });
      expect(status).not.toHaveProperty("paymentPageReopenable");
      expect(provider.observe).not.toHaveBeenCalled();
    });

    test("offers the stored payment page again just inside its reopening window while the provider can't be asked", async () => {
      const status = await getPaidStatus(
        paidAt.add({ minutes: 5, seconds: 59 }),
        pendingPayment
      );

      expect(status).toMatchObject({
        status: "pending",
        paymentPageReopenable: true,
      });
    });

    test("offers the stored payment page past the provisional window while the provider's order shows no activity", async () => {
      const provider = observePaymentPagesAs("no_activity");
      const status = await getPaidStatus(
        paidAt.add({ minutes: 20 }),
        pendingPayment,
        { provider }
      );

      expect(status).toMatchObject({
        status: "pending",
        paymentPageReopenable: true,
      });
      expect(provider.observe).toHaveBeenCalledTimes(1);
    });

    test("stops offering the stored payment page once the provider's order shows activity", async () => {
      const status = await getPaidStatus(
        paidAt.add({ minutes: 1 }),
        pendingPayment,
        { provider: observePaymentPagesAs("activity") }
      );

      expect(status).toMatchObject({ status: "pending" });
      expect(status).not.toHaveProperty("paymentPageReopenable");
    });

    test.each([
      ["awaiting_payment", true],
      ["pending", false],
    ] as const)(
      "reuses a refresh's provider read (%s) instead of asking the provider again",
      async (refreshedAs, reopenable) => {
        const provider = observePaymentPagesAs("unknown");
        const status = await getPaidStatus(
          paidAt.add({ minutes: 20 }),
          pendingPayment,
          { provider, refreshedAs }
        );

        expect(status).toMatchObject({ status: "pending" });
        expect("paymentPageReopenable" in status).toBe(reopenable);
        expect(provider.observe).not.toHaveBeenCalled();
      }
    );

    test("stops offering the stored payment page when the abandonment cutoff passes while the provider answers", async () => {
      const provider = observePaymentPagesAs("no_activity", {
        answersAfter: "2 seconds",
      });
      const status = await getPaidStatus(
        paidAt.add({ minutes: 29, seconds: 59 }),
        pendingPayment,
        { provider }
      );

      expect(provider.observe).toHaveBeenCalledTimes(1);
      expect(status).not.toHaveProperty("paymentPageReopenable");
    });

    test("asks the provider about no page once the payment is past its abandonment cutoff", async () => {
      const provider = observePaymentPagesAs("no_activity");
      await getPaidStatus(paidAt.add({ minutes: 45 }), pendingPayment, {
        provider,
      });

      expect(provider.observe).not.toHaveBeenCalled();
    });

    test("stops offering the stored payment page once its reopening window ends while the provider can't be asked, and the payment stays pending", async () => {
      const status = await getPaidStatus(
        paidAt.add({ minutes: 6 }),
        pendingPayment
      );

      expect(status).toMatchObject({ status: "pending" });
      expect(status).not.toHaveProperty("paymentPageReopenable");
    });

    test("offers support for a payment still unconfirmed after the abandonment cutoff", async () => {
      const status = await getPaidStatus(
        paidAt.add({ minutes: 45 }),
        pendingPayment
      );

      expect(status).toMatchObject({
        status: "payment_pending_delayed",
        supportContactPrefill: { email: testEmailAddress("ada") },
      });
    });

    test("keeps a bounced confirmation as a failed fulfillment with its address", async () => {
      const status = await getPaidStatus(paidAt.add({ minutes: 2 }), {
        fulfillmentState: "failed",
        fulfillmentFailedAt: paidAt.add({ minutes: 1 }),
        fulfillmentEmailFailed: true,
        fulfillmentFailureCode: "fulfillment_email_failed",
      });

      expect(status).toMatchObject({
        status: "fulfillment_failed",
        supportContactPrefill: { email: testEmailAddress("ada") },
      });
    });

    // A confirmation that never reports delivery, such as one sent to an
    // address whose domain check was inconclusive, must not keep promising
    // automatic completion.
    test("reports a delivery that never arrived as delayed, with a support contact", async () => {
      const status = await getPaidStatus(paidAt.add({ minutes: 45 }));

      expect(status).toMatchObject({
        status: "paid_delivery_delayed",
        supportContactPrefill: {
          name: "Ada Lovelace",
          email: testEmailAddress("ada"),
        },
      });
    });
  });

  test("omits summary but keeps the retry selection when only a failed payment attempt is available", async () => {
    const { CheckoutStatusService } = await import("./checkout-status.service");
    const { ProviderPaymentFinalizationService } = await import(
      "../payment/provider-payment-finalization.service"
    );
    const { WorkspaceReservationRepository } = await import(
      "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository"
    );
    const { PaymentAttemptRepository } = await import(
      "../repositories/payment-attempt.repository"
    );

    const reservations = {
      isWithdrawn: () => Effect.succeed(false),
      findById: mock(() =>
        Effect.succeed(
          makeReservation({
            paymentState: "failed",
            reservationDetails: {
              kind: "cowork",
              entryTier: "reserved-desk",
              coffee: true,
              monitorOption: "2x27-qhd",
            },
          })
        )
      ),
    };
    const paymentAttempts = {
      findNewestForReservation: () =>
        Effect.succeed(makePaymentAttempt({ state: "failed" })),
      findDisplayableForReservation: mock(() =>
        Effect.succeed(
          makePaymentAttempt({
            state: "failed",
            amount: {
              value: 99_999,
              exponent: 2,
              currency: "CZK",
            },
          })
        )
      ),
    };
    const finalization: ProviderPaymentFinalizationServiceType = {
      finalizePendingProviderPayment: mock(() => Effect.die("not used")),
    };
    const getReservationWithoutCustomer =
      makeDotypos().getReservationWithoutCustomer;

    const status = await Effect.gen(function* () {
      const service = yield* CheckoutStatusService;
      return yield* service.getStatus({
        orderId: "0198c1a2-cc76-7c23-83b3-0a10457ef2cb",
        returnOutcome: "cancelled",
      });
    }).pipe(
      Effect.provide(
        CheckoutStatusService.Configured.pipe(
          Layer.provide(testReservationPaymentWindow()),
          Layer.provide(NoReservationInvitees),
          Layer.provide(observePaymentPagesAs("unknown").layer),
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderPaymentFinalizationService, finalization),
              Layer.mock(WorkspaceReservationRepository, reservations),
              Layer.mock(PaymentAttemptRepository, paymentAttempts),
              reviewSandboxLayer,
              dotyposLayer(makeDotypos({ getReservationWithoutCustomer })),
              noLatePaymentLayer(),
              SeatingMapReleaseGate.fromDecision(true)
            )
          )
        )
      ),
      Effect.runPromise
    );

    expect(status.status).toBe("payment_failed");
    expect(status.summary).toBeUndefined();
    // Only the retry selection reads the reservation; the failed attempt's
    // amount never reaches the page.
    expect(getReservationWithoutCustomer).toHaveBeenCalledTimes(1);
    expect(status).toMatchObject({
      retrySelection: {
        kind: "cowork",
        entryTier: "reserved-desk",
        date: "2026-06-20",
      },
    });
  });

  test("keeps status renderable when Dotypos summary lookup fails", async () => {
    const { CheckoutStatusService } = await import("./checkout-status.service");
    const { ProviderPaymentFinalizationService } = await import(
      "../payment/provider-payment-finalization.service"
    );
    const { WorkspaceReservationRepository } = await import(
      "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository"
    );
    const { PaymentAttemptRepository } = await import(
      "../repositories/payment-attempt.repository"
    );

    const reservations = {
      isWithdrawn: () => Effect.succeed(false),
      findById: mock(() =>
        Effect.succeed(
          makeReservation({
            paymentState: "paid",
            fulfillmentState: "fulfilled",
          })
        )
      ),
    };
    const paymentAttempts = {
      findDisplayableForReservation: mock(() =>
        Effect.succeed(makePaymentAttempt())
      ),
    };
    const finalization: ProviderPaymentFinalizationServiceType = {
      finalizePendingProviderPayment: mock(() => Effect.die("not used")),
    };

    const status = await Effect.gen(function* () {
      const service = yield* CheckoutStatusService;
      return yield* service.getStatus({
        orderId: "0198c1a2-cc76-7c23-83b3-0a10457ef2cb",
        returnOutcome: "success",
      });
    }).pipe(
      Effect.provide(
        CheckoutStatusService.Configured.pipe(
          Layer.provide(testReservationPaymentWindow()),
          Layer.provide(NoReservationInvitees),
          Layer.provide(observePaymentPagesAs("unknown").layer),
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderPaymentFinalizationService, finalization),
              Layer.mock(WorkspaceReservationRepository, reservations),
              Layer.mock(PaymentAttemptRepository, paymentAttempts),
              reviewSandboxLayer,
              dotyposLayer(
                makeDotypos({
                  getReservationWithoutCustomer: mock(() =>
                    Effect.fail("down")
                  ),
                })
              ),
              noLatePaymentLayer(),
              SeatingMapReleaseGate.fromDecision(true)
            )
          )
        )
      ),
      Effect.runPromise
    );

    expect(status.status).toBe("fulfilled");
    expect(status.summary).toBeUndefined();
  });
});
describe("CheckoutStatusService shared payment window", () => {
  const orderId = makeReservation().id;
  const card = makePaymentAttempt({
    orderId,
    state: "failed",
    failureCode: "nexi_payment_failed",
    lastProviderStatus: "DECLINED",
  });
  const pendingCard = makePaymentAttempt({ orderId, state: "pending" });
  const transfer = makePaymentAttempt({
    orderId,
    id: "transfer-attempt",
    provider: "fio",
    state: "pending",
  });
  const window = {
    orderId,
    accountKey: "synthetic-account",
    expiresAt: testInstant().add({ minutes: 30 }),
    cardAttemptId: card.id,
    qrAttemptId: null,
  };
  const statusOf = async ({
    cardAttempt = card,
    declineOnRefresh = false,
    paymentWindow = window,
    active = cardAttempt,
    now = testInstant().add({ minutes: 1 }),
    dotypos = makeDotypos(),
    authorized = true,
    reservation = {},
  }: {
    readonly cardAttempt?: ReturnType<typeof makePaymentAttempt>;
    readonly declineOnRefresh?: boolean;
    readonly paymentWindow?:
      | (Omit<typeof window, "qrAttemptId"> & {
          readonly qrAttemptId: string | null;
        })
      | null;
    readonly active?: ReturnType<typeof makePaymentAttempt>;
    readonly now?: Temporal.Instant;
    readonly dotypos?: ReturnType<typeof makeDotypos>;
    readonly authorized?: boolean;
    readonly reservation?: Partial<WorkspaceReservation>;
  } = {}) => {
    const { CheckoutStatusService } = await import("./checkout-status.service");
    const { loadCheckoutStatusPage } = await import(
      "./checkout-status-page.server"
    );
    const { WorkspaceReservationRepository } = await import(
      "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository"
    );
    const { PaymentAttemptRepository } = await import(
      "../repositories/payment-attempt.repository"
    );
    const { ProviderPaymentFinalizationService } = await import(
      "../payment/provider-payment-finalization.service"
    );
    const provider = observePaymentPagesAs("no_activity");
    let storedCard = cardAttempt;
    const finalizePendingProviderPayment = mock(() =>
      Effect.sync(() => {
        if (declineOnRefresh) storedCard = card;
        return storedCard.state === "pending"
          ? ("awaiting_payment" as const)
          : ("terminal" as const);
      })
    );
    const findById = mock((id: string) =>
      Effect.succeed(
        [storedCard, active].find((item) => item.id === id) ?? null
      )
    );
    const findPaymentWindow = mock(() => Effect.succeed(paymentWindow));
    const findCardAttempt = mock(() =>
      Effect.succeed(
        paymentWindow?.cardAttemptId === storedCard.id ? storedCard : null
      )
    );
    const state = await Effect.gen(function* () {
      yield* TestClock.setTime(now.epochMilliseconds);
      return yield* loadCheckoutStatusPage(
        yield* CheckoutStatusService,
        {
          isAuthorized: ({ permission }) =>
            Effect.succeed(permission === "view-status" && authorized),
          authorizeViewer: () => Effect.die("unexpected access check"),
        },
        {
          orderId: workspaceReservationIdSchema.make(orderId),
          returnOutcome: "success",
          locale: "en-US",
          requestHeaders: new Headers(),
        }
      );
    }).pipe(
      Effect.provide(
        CheckoutStatusService.Configured.pipe(
          Layer.provide(
            Layer.mergeAll(
              NoReservationInvitees,
              reviewSandboxLayer,
              noLatePaymentLayer(),
              provider.layer,
              dotyposLayer(dotypos),
              SeatingMapReleaseGate.fromDecision(false),
              Layer.mock(WorkspaceReservationRepository, {
                isWithdrawn: () => Effect.succeed(false),
                findById: () =>
                  Effect.succeed(
                    makeReservation({
                      activePaymentAttemptId: active.id,
                      ...reservation,
                    })
                  ),
              }),
              Layer.mock(QrPaymentRepository, {
                findPaymentWindow,
                findCardAttempt,
              }),
              Layer.mock(PaymentAttemptRepository, {
                findById,
                findDisplayableForReservation: () =>
                  Effect.succeed(active.state === "pending" ? active : null),
              }),
              Layer.mock(ProviderPaymentFinalizationService, {
                finalizePendingProviderPayment,
              })
            )
          )
        )
      ),
      Effect.provide(TestClock.layer()),
      Effect.runPromise
    );
    expect(provider.observe).not.toHaveBeenCalled();
    if (!authorized) {
      expect(findById).not.toHaveBeenCalled();
      expect(findCardAttempt).not.toHaveBeenCalled();
      expect(finalizePendingProviderPayment).not.toHaveBeenCalled();
    }
    if (paymentWindow && authorized) {
      expect(findPaymentWindow).toHaveBeenCalledTimes(1);
      if (cardAttempt.state === "pending") {
        expect(finalizePendingProviderPayment).toHaveBeenCalledTimes(1);
        expect(finalizePendingProviderPayment).toHaveBeenCalledWith(
          expect.objectContaining({ paymentAttemptId: cardAttempt.id })
        );
      } else {
        expect(finalizePendingProviderPayment).not.toHaveBeenCalled();
      }
      const ids = findById.mock.calls.map(([id]) => id);
      expect(new Set(ids).size).toBe(ids.length);
    }
    return state;
  };

  test.each([
    ["card", pendingCard],
    ["transfer", transfer],
  ] as const)(
    "shows a newly verified decline and the accepted price in the same refresh (%s first)",
    async (_, active) => {
      const status = await statusOf({
        active,
        cardAttempt: pendingCard,
        paymentWindow: { ...window, qrAttemptId: transfer.id },
        declineOnRefresh: true,
      });
      expect(status).toMatchObject({
        status: "pending",
        paymentStatus: "pending",
        cardDeclined: true,
        summary: { price: active.amount, kind: "cowork" },
      });
      expect(status).not.toHaveProperty("paymentPageReopenable");
      expect(status).not.toHaveProperty("paymentRetryUnavailable");
      expect(status).not.toHaveProperty("paymentUnfinishedAtBankStep");
    }
  );

  test.each([
    ["card only", card, window],
    ["card then transfer", card, { ...window, qrAttemptId: transfer.id }],
    ["transfer then card", transfer, { ...window, qrAttemptId: transfer.id }],
  ] as const)(
    "keeps the accepted summary and declined card separate from the pending order (%s)",
    async (_, active, paymentWindow) => {
      const status = await statusOf({ active, paymentWindow });
      expect(status).toMatchObject({
        status: "pending",
        paymentStatus: "pending",
        cardDeclined: true,
        summary: { price: card.amount, kind: "cowork" },
      });
      expect(status.summary?.reservedFrom.toString()).toBe(
        "2026-06-19T22:00:00Z"
      );
      expect(status.summary?.reservedUntil.toString()).toBe(
        "2026-06-20T22:00:00Z"
      );
      expect(status).not.toHaveProperty("paymentPageReopenable");
      expect(status).not.toHaveProperty("retrySelection");
      expect(status).not.toHaveProperty("lastProviderStatus");
      expect(status).not.toHaveProperty("providerOrderId");
    }
  );

  test("keeps the late warning and summary until the pending order resolves", async () => {
    const status = await statusOf({ now: window.expiresAt });
    expect(status).toMatchObject({
      status: "payment_pending_delayed",
      cardDeclined: true,
      summary: { price: card.amount },
    });
    expect(status).not.toHaveProperty("paymentPageReopenable");
    expect(status).not.toHaveProperty("retrySelection");
  });

  test("keeps the verified decline when booking details cannot be read", async () => {
    const status = await statusOf({
      dotypos: makeDotypos({
        getReservationWithoutCustomer: () => Effect.fail("down"),
      }),
    });
    expect(status).toMatchObject({ status: "pending", cardDeclined: true });
    expect(status.summary).toBeUndefined();
  });

  test.each([
    ["different failure", { ...card, lastProviderStatus: "THREEDS_FAILED" }],
    ["no outcome", { ...card, lastProviderStatus: null }],
    ["cancelled", { ...card, state: "cancelled" }],
    ["in progress despite an earlier decline", { ...card, state: "pending" }],
  ] as const)(
    "does not infer decline from a card being unavailable (%s)",
    async (_, cardAttempt) => {
      const status = await statusOf({ cardAttempt });
      expect(status).not.toHaveProperty("cardDeclined");
      expect(status.summary?.price).toEqual(card.amount);
    }
  );

  test.each([
    ["no shared window", null, card],
    ["another card", { ...window, cardAttemptId: "another-card" }, card],
    [
      "another reservation",
      window,
      { ...card, workspaceReservationId: "another-reservation" },
    ],
    ["another order", window, { ...card, orderId: "another-order" }],
    ["another provider", window, { ...card, provider: "mock" }],
  ] as const)(
    "rejects an unrelated failed attempt (%s)",
    async (_, paymentWindow, cardAttempt) => {
      const status = await statusOf({ cardAttempt, paymentWindow });
      expect(status).not.toHaveProperty("cardDeclined");
      expect(status.summary).toBeUndefined();
    }
  );

  test.each([
    ["unrelated transfer", { ...transfer, id: "another-transfer" }],
    ["another payment method", { ...transfer, provider: "nexi" }],
    [
      "different amount",
      { ...transfer, amount: { ...transfer.amount, value: 100 } },
    ],
  ] as const)(
    "ignores the decline for a mismatched QR attempt (%s)",
    async (_, active) => {
      const status = await statusOf({
        active,
        paymentWindow: { ...window, qrAttemptId: transfer.id },
      });
      expect(status).not.toHaveProperty("cardDeclined");
    }
  );

  test("an operator cancellation takes priority over a card decline", async () => {
    const status = await statusOf({
      reservation: {
        reservationState: "cancelled",
        cancellationCause: "operator",
      },
    });
    expect(status.status).toBe("reservation_cancelled");
    expect(status).not.toHaveProperty("cardDeclined");
    expect(status).not.toHaveProperty("paymentPageReopenable");
  });

  test("reveals neither decline nor summary to an unauthorized visitor", async () => {
    expect(await statusOf({ authorized: false })).toEqual({
      orderId,
      returnOutcome: "success",
      status: "not_found",
    });
  });
});

describe("CheckoutStatusService summary reconstruction", () => {
  const loadReconstructedStatus = async (input: {
    readonly reservation: ReturnType<typeof makeReservation>;
    readonly attempt: ReturnType<typeof makePaymentAttempt>;
    readonly dotypos: ReturnType<typeof makeDotypos>;
  }) => {
    const { CheckoutStatusService } = await import("./checkout-status.service");
    const { ProviderPaymentFinalizationService } = await import(
      "../payment/provider-payment-finalization.service"
    );
    const { WorkspaceReservationRepository } = await import(
      "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository"
    );
    const { PaymentAttemptRepository } = await import(
      "../repositories/payment-attempt.repository"
    );

    return Effect.gen(function* () {
      const service = yield* CheckoutStatusService;
      return yield* service.getStatus({
        orderId: "0198c1a2-cc76-7c23-83b3-0a10457ef2cb",
        returnOutcome: "success",
        includeSupportContact: false,
      });
    }).pipe(
      Effect.provide(
        CheckoutStatusService.Configured.pipe(
          Layer.provide(testReservationPaymentWindow()),
          Layer.provide(NoReservationInvitees),
          Layer.provide(observePaymentPagesAs("unknown").layer),
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderPaymentFinalizationService, {
                finalizePendingProviderPayment: mock(() =>
                  Effect.die("not used")
                ),
              }),
              Layer.mock(WorkspaceReservationRepository, {
                isWithdrawn: () => Effect.succeed(false),
                findById: mock(() => Effect.succeed(input.reservation)),
              }),
              Layer.mock(PaymentAttemptRepository, {
                findNewestForReservation: () => Effect.succeed(input.attempt),
                findDisplayableForReservation: mock(() =>
                  Effect.succeed(input.attempt)
                ),
              }),
              reviewSandboxLayer,
              dotyposLayer(input.dotypos),
              noLatePaymentLayer(),
              SeatingMapReleaseGate.fromDecision(true)
            )
          )
        )
      ),
      Effect.runPromise
    );
  };
  const reservedDeskDetails = {
    kind: "cowork",
    entryTier: "reserved-desk",
    coffee: true,
    monitorOption: "2x27-qhd",
  } as const;

  test("keeps the table placement but omits the summary when the Dotypos reservation time is unreadable", async () => {
    const tables = [
      {
        id: "reserved-desk-7",
        name: "Desk 7",
        seats: "1",
        tags: ["cowork:reserved-desk"],
      },
    ];
    const status = await loadReconstructedStatus({
      reservation: makeReservation({
        paymentState: "paid",
        fulfillmentState: "fulfilled",
        reservationDetails: reservedDeskDetails,
      }),
      attempt: makePaymentAttempt(),
      dotypos: makeDotypos({
        getReservationWithoutCustomer: mock(() =>
          Effect.succeed({
            id: "dotypos-reservation-id",
            _customerId: "customer-id",
            _tableId: "reserved-desk-7",
            startDate: "not a date",
            endDate: "2026-06-21T00:00:00.000+02:00",
            seats: "1",
            status: "CONFIRMED",
          })
        ),
        getTables: mock(() => Effect.succeed(tables)),
      }),
    });

    expect(status).toMatchObject({
      status: "fulfilled",
      kind: "cowork",
      table: { mode: "assigned", name: "Desk 7" },
    });
    expect(status.summary).toBeUndefined();
  });

  test("omits the summary without reading Dotypos when the order has no Dotypos reservation", async () => {
    const dotypos = makeDotypos();
    const status = await loadReconstructedStatus({
      reservation: makeReservation({
        paymentState: "paid",
        fulfillmentState: "fulfilled",
        dotyposReservationId: null,
      }),
      attempt: makePaymentAttempt(),
      dotypos,
    });

    expect(status).toMatchObject({ status: "fulfilled", kind: "cowork" });
    expect(status.summary).toBeUndefined();
    expect(dotypos.getReservationWithoutCustomer).not.toHaveBeenCalled();
  });

  test("reads the Dotypos reservation after the attempt for an ended payment whose active attempt is still usable", async () => {
    const dotypos = makeDotypos();
    const status = await loadReconstructedStatus({
      reservation: makeReservation({
        paymentState: "expired",
        reservationDetails: reservedDeskDetails,
      }),
      attempt: makePaymentAttempt({ state: "created" }),
      dotypos,
    });

    expect(status).toMatchObject({
      status: "expired",
      kind: "cowork",
      summary: {
        entryTier: "reserved-desk",
        price: { value: 55_000, exponent: 2, currency: "CZK" },
      },
    });
    // The summary and the retry selection each read the reservation.
    expect(dotypos.getReservationWithoutCustomer).toHaveBeenCalledTimes(2);
  });
});

describe("CheckoutStatusService retry selection", () => {
  const getStatusFor = async ({
    dotypos = makeDotypos(),
    elapsed,
    latePaymentRecovery = null,
    newestAttempt = makePaymentAttempt({ state: "failed" }),
    paymentWindowEnd,
    reservation,
  }: {
    readonly dotypos?: ReturnType<typeof makeDotypos>;
    /** Runs on a test clock advanced by this much while the status loads. */
    readonly elapsed?: Duration.Input;
    readonly latePaymentRecovery?: object | null;
    readonly newestAttempt?: ReturnType<typeof makePaymentAttempt>;
    /** The order could be paid by QR as well as by card until then. */
    readonly paymentWindowEnd?: Temporal.Instant;
    readonly reservation: ReturnType<typeof makeReservation>;
  }) => {
    const { CheckoutStatusService } = await import("./checkout-status.service");
    const { ProviderPaymentFinalizationService } = await import(
      "../payment/provider-payment-finalization.service"
    );
    const { WorkspaceReservationRepository } = await import(
      "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository"
    );
    const { PaymentAttemptRepository } = await import(
      "../repositories/payment-attempt.repository"
    );

    const getStatus = Effect.gen(function* () {
      const service = yield* CheckoutStatusService;
      return yield* service.getStatus({
        orderId: "0198c1a2-cc76-7c23-83b3-0a10457ef2cb",
        returnOutcome: "cancelled",
      });
    });

    return (
      elapsed === undefined
        ? getStatus
        : Effect.gen(function* () {
            const fiber = yield* Effect.forkChild(getStatus);
            yield* TestClock.adjust(elapsed);
            return yield* Fiber.join(fiber);
          }).pipe(Effect.provide(TestClock.layer()))
    ).pipe(
      Effect.provide(
        CheckoutStatusService.Configured.pipe(
          Layer.provide(testReservationPaymentWindow(paymentWindowEnd)),
          Layer.provide(NoReservationInvitees),
          Layer.provide(observePaymentPagesAs("unknown").layer),
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProviderPaymentFinalizationService, {
                finalizePendingProviderPayment: mock(() =>
                  Effect.die("not used")
                ),
              }),
              Layer.mock(WorkspaceReservationRepository, {
                isWithdrawn: () => Effect.succeed(false),
                findById: mock(() => Effect.succeed(reservation)),
              }),
              Layer.mock(PaymentAttemptRepository, {
                findNewestForReservation: () => Effect.succeed(newestAttempt),
                findDisplayableForReservation: mock(() =>
                  Effect.succeed(makePaymentAttempt({ state: "failed" }))
                ),
                findById: mock(() =>
                  Effect.succeed(makePaymentAttempt({ state: "failed" }))
                ),
              }),
              reviewSandboxLayer,
              dotyposLayer(dotypos),
              Layer.mock(LatePaymentRecoveryRepository, {
                findLatestByWorkspaceReservationId: mock(() =>
                  Effect.succeed(latePaymentRecovery)
                ),
              }),
              Layer.mock(LatePaymentVerificationService, {
                startRecoveryIfSettled: mock(() =>
                  Effect.succeed("not_applicable" as const)
                ),
              }),
              SeatingMapReleaseGate.fromDecision(false)
            )
          )
        )
      ),
      Effect.runPromise
    );
  };

  test("shows a Dotypos cancellation while payment is still pending", async () => {
    const getReservationWithoutCustomer = mock(() =>
      Effect.succeed({
        id: "dotypos-reservation-id",
        _customerId: "customer-id",
        startDate: "2026-06-20T00:00:00.000+02:00",
        endDate: "2026-06-21T00:00:00.000+02:00",
        seats: "1",
        status: "CANCELLED",
      })
    );
    const result = await getStatusFor({
      reservation: makeReservation(),
      dotypos: makeDotypos({ getReservationWithoutCustomer }),
      elapsed: "1 second",
    });

    expect(result).toMatchObject({
      status: "reservation_cancelled",
      paymentStatus: "pending",
    });
    expect(getReservationWithoutCustomer).toHaveBeenCalledTimes(1);
  });

  test.each(["paid", "cancelled"] as const)(
    "shows an operator cancellation with payment %s",
    async (paymentState) => {
      const result = await getStatusFor({
        reservation: makeReservation({
          reservationState: "cancelled",
          cancellationCause: "operator",
          paymentState,
          fulfillmentState: "fulfilled",
        }),
      });

      expect(result).toMatchObject({
        status: "reservation_cancelled",
        paymentStatus: paymentState,
      });
      expect("retrySelection" in result).toBe(false);
      expect("paymentPageReopenable" in result).toBe(false);
    }
  );

  test.each(["failed", "cancelled", "expired"] as const)(
    "offers no payment of a replaced booking after a %s payment",
    async (paymentState) => {
      const result = await getStatusFor({
        reservation: makeReservation({
          reservationState: "cancelled",
          cancellationCause: "checkout_superseded",
          paymentState,
        }),
      });

      expect(result).toMatchObject({
        status: "reservation_cancelled",
        paymentStatus: paymentState,
      });
      expect(result).not.toHaveProperty("retrySelection");
      expect(result).not.toHaveProperty("cardDeclined");
      expect(result).not.toHaveProperty("paymentPageReopenable");
      expect(
        checkoutStatusTraits[result.status].offersPaymentRetryInPlace
      ).toBe(false);
      expect(checkoutStatusTraits[result.status].offersNewReservation).toBe(
        true
      );
    }
  );

  test.each([
    { paymentState: "failed", status: "payment_failed" },
    { paymentState: "cancelled", status: "cancelled" },
    { paymentState: "expired", status: "expired" },
  ])(
    "rebuilds the booked cowork selection after a $paymentState payment",
    async ({ paymentState, status }) => {
      const result = await getStatusFor({
        reservation: makeReservation({
          paymentState,
          reservationState: "cancelled",
          reservationDetails: {
            kind: "cowork",
            entryTier: "reserved-desk",
            coffee: true,
            monitorOption: "2x27-qhd",
          },
        }),
        dotypos: makeDotypos({
          getReservationWithoutCustomer: mock(() =>
            Effect.succeed({
              id: "dotypos-reservation-id",
              _customerId: "customer-id",
              startDate: "2099-06-12T00:00:00.000+02:00",
              endDate: "2099-06-13T00:00:00.000+02:00",
              seats: "1",
              status: "CANCELLED",
            })
          ),
        }),
      });

      expect(result.status).toBe(status);
      expect(result).toMatchObject({
        retrySelection: {
          kind: "cowork",
          entryTier: "reserved-desk",
          date: "2099-06-12",
          coffee: true,
          monitorOption: "2x27-qhd",
        },
      });
    }
  );

  test("rebuilds the booked meeting-room start and duration", async () => {
    const result = await getStatusFor({
      reservation: makeReservation({
        paymentState: "failed",
        reservationDetails: {
          kind: "meeting-room",
          duration: { unit: "hour", amount: 4 },
        },
      }),
      dotypos: makeDotypos({
        getReservationWithoutCustomer: mock(() =>
          Effect.succeed({
            id: "dotypos-reservation-id",
            _customerId: "customer-id",
            startDate: "2099-08-13T14:00:00.000+02:00",
            endDate: "2099-08-13T18:00:00.000+02:00",
            seats: "1",
            status: "NEW",
          })
        ),
      }),
    });

    expect(result).toMatchObject({
      retrySelection: {
        kind: "meeting-room",
        startDateTime: "2099-08-13T14:00",
        duration: "hour:4",
      },
    });
  });

  test.each([
    ["readable", "3", 3],
    ["unreadable", "abc", 2],
  ] as const)(
    "rebuilds the booked office start date, day count, and seats with %s Dotypos seats",
    async (_readability, dotyposSeats, expectedSeats) => {
      const result = await getStatusFor({
        reservation: makeReservation({
          paymentState: "expired",
          reservationDetails: { kind: "office", dayCount: 3, seats: 2 },
        }),
        dotypos: makeDotypos({
          getReservationWithoutCustomer: mock(() =>
            Effect.succeed({
              id: "dotypos-reservation-id",
              _customerId: "customer-id",
              startDate: "2099-06-20T00:00:00.000+02:00",
              endDate: "2099-06-23T00:00:00.000+02:00",
              seats: dotyposSeats,
              status: "CANCELLED",
            })
          ),
        }),
      });

      expect(result).toMatchObject({
        retrySelection: {
          kind: "office",
          startsOn: "2099-06-20",
          dayCount: 3,
          seats: expectedSeats,
        },
      });
    }
  );

  test("renders a retry status without a selection when Dotypos can't load the reservation", async () => {
    const result = await getStatusFor({
      reservation: makeReservation({ paymentState: "failed" }),
      dotypos: makeDotypos({
        getReservationWithoutCustomer: mock(() => Effect.fail("down")),
      }),
    });

    expect(result.status).toBe("payment_failed");
    expect(result).not.toHaveProperty("retrySelection");
  });

  test("renders a retry status without a selection when Dotypos doesn't answer in time", async () => {
    const result = await getStatusFor({
      reservation: makeReservation({ paymentState: "cancelled" }),
      dotypos: makeDotypos({
        getReservationWithoutCustomer: mock(() => Effect.never),
      }),
      elapsed: "8 seconds",
    });

    expect(result.status).toBe("cancelled");
    expect(result).not.toHaveProperty("retrySelection");
  });

  test.each([
    { paymentState: "cancelled", status: "cancelled" },
    { paymentState: "expired", status: "expired" },
  ])(
    "marks a $paymentState payment released at an unfinished bank step, which can't be retried in place",
    async ({ paymentState, status }) => {
      const reservation = makeReservation({
        paymentState,
        reservationState: "cancelled",
        reservationDetails: {
          kind: "cowork",
          entryTier: "reserved-desk",
          coffee: true,
          monitorOption: "2x27-qhd",
        },
      });
      const dotypos = makeDotypos({
        getReservationWithoutCustomer: mock(() =>
          Effect.succeed({
            id: "dotypos-reservation-id",
            _customerId: "customer-id",
            startDate: "2099-06-12T00:00:00.000+02:00",
            endDate: "2099-06-13T00:00:00.000+02:00",
            seats: "1",
            status: "CANCELLED",
          })
        ),
      });
      const released = await getStatusFor({
        reservation,
        dotypos,
        newestAttempt: makePaymentAttempt({
          state: paymentState,
          ...unpaidOutcomeColumns("bank_step_unfinished"),
          failureCode: "renamed_code",
        }),
      });

      expect(released).toMatchObject({
        status,
        paymentRetryUnavailable: true,
        paymentUnfinishedAtBankStep: true,
      });
      expect(released).toHaveProperty("retrySelection");
      const noBankOutcome = await getStatusFor({
        reservation,
        newestAttempt: makePaymentAttempt({
          state: paymentState,
          failureCode: unpaidOutcomeColumns("bank_step_unfinished").failureCode,
        }),
      });
      expect(noBankOutcome).not.toHaveProperty("paymentUnfinishedAtBankStep");
      expect(noBankOutcome).not.toHaveProperty("paymentRetryUnavailable");
    }
  );

  test.each([
    { paymentState: "failed", status: "payment_failed" },
    { paymentState: "cancelled", status: "cancelled" },
    { paymentState: "expired", status: "expired" },
  ])(
    "marks a $paymentState order that a bank transfer could also pay, which can't be retried in place",
    async ({ paymentState, status }) => {
      const reservation = makeReservation({ paymentState });
      const paymentWindowEnd = Temporal.Instant.from("2099-06-12T10:00:00Z");

      const payableByQr = await getStatusFor({ reservation, paymentWindowEnd });
      expect(payableByQr).toMatchObject({
        status,
        paymentRetryUnavailable: true,
      });
      expect(payableByQr).not.toHaveProperty("paymentUnfinishedAtBankStep");
      expect(await getStatusFor({ reservation })).not.toHaveProperty(
        "paymentRetryUnavailable"
      );
      // An order with another outcome offers no retry to refuse.
      expect(
        await getStatusFor({
          reservation: makeReservation({ paymentState: "pending" }),
          paymentWindowEnd,
        })
      ).not.toHaveProperty("paymentRetryUnavailable");
    }
  );

  test("offers no retry once a late payment for the expired checkout takes over", async () => {
    const result = await getStatusFor({
      reservation: makeReservation({ paymentState: "expired" }),
      latePaymentRecovery: {
        id: "late-payment-recovery",
        paymentAttemptId: "attempt-provider-return",
        state: "refund_required",
      },
    });

    expect(result.status).toBe("late_payment_refund");
    expect(result).not.toHaveProperty("retrySelection");
  });

  test("never reads the reservation for a payment that is still pending", async () => {
    const dotypos = makeDotypos();
    const result = await getStatusFor({
      reservation: makeReservation({ paymentState: "pending" }),
      dotypos,
    });

    expect(result).not.toHaveProperty("retrySelection");
    // Only the summary reconstruction reads it.
    expect(dotypos.getReservationWithoutCustomer).toHaveBeenCalledTimes(1);
  });
});
