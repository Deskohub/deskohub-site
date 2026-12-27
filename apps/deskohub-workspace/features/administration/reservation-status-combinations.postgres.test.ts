import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import { RestoredInvoicePlans } from "@deskohub/workspace-backend/features/accounting/backend/restored-invoice-plan";
import "@/shared/testing/workspace-test-env";

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  type DotyposCustomerId,
  DotyposCustomerIdSchema,
  DotyposReservationIdSchema,
} from "@deskohub/dotypos";
import { DotyposServiceMock } from "@deskohub/dotypos/backend/service.mock";
import { EmailDeliveryIdSchema } from "@deskohub/email";
import type { AdministrationReservationListStatusFilter } from "@deskohub/workspace-admin-api";
import { holdOutcomeColumns } from "@deskohub/workspace-backend/features/reservation/backend/hold-outcome";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Effect, Layer, Option } from "effect";
import {
  contractWithdrawals,
  type FulfillmentState,
  fioPaymentSettlements,
  fulfillmentStates,
  type LatePaymentRecoveryState,
  latePaymentRecoveries,
  orders,
  type PaymentRefundState,
  type PaymentState,
  paymentAttempts,
  paymentStates,
  type ReservationHoldOutcome,
  type ReservationState,
  reservationStates,
  workspaceReservations,
} from "@/db/schema";
import { ReservationAuthorDirectory } from "@/features/account";
import {
  checkoutAttemptKeySchema,
  paymentAttemptIdSchema,
} from "@/features/checkout/checkout-identifiers";
import {
  type WorkspaceReservationId,
  workspaceReservationIdSchema,
} from "@/features/reservation/persistence-contracts";
import { standaloneReservationOrderId } from "@/features/reservation/reservation-order-id.test-utils";
import {
  fixtureReservationAuthorId,
  workspaceFixtures,
} from "@/shared/testing/workspace-fixtures.test-utils";
import { connectWorkspacePostgresTestDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { AdministrationService } from "./administration.service";
import { PaymentAdministrationServiceMock } from "./payment-administration.service.mock";
import { PostHogReservationHistory } from "./posthog-reservation-history";

const testDatabase = await connectWorkspacePostgresTestDatabase();

const now = Temporal.Now.instant();

type Transfer = "winner" | "refund_required" | "review_required" | "refunded";

/** What else is stored about a booking's payment, besides its own states. */
type PaymentRecords = {
  readonly name: string;
  readonly failureCode?: string;
  readonly holdOutcome?: ReservationHoldOutcome;
  readonly provider?: "nexi" | "fio";
  readonly refundState?: PaymentRefundState;
  readonly recoveryState?: LatePaymentRecoveryState;
  /** The payment ended unpaid while its provider still holds money of it. */
  readonly unsettled?:
    | "workspace_money_not_captured"
    | "workspace_payment_mismatch"
    | "workspace_payment_partly_refunded";
  /** A QR transfer whose state its payment attempt doesn't carry. */
  readonly transfer?: Transfer;
  /** The customer withdrew; the amount owed until the booking is cancelled. */
  readonly withdrawalRefund?: number;
  /** A step of settling the withdrawal failed. */
  readonly withdrawalFailure?: true;
};

const refundStates = ["not_required", "required", "refunded"] as const;
const recoveryStates = [
  undefined,
  "pending",
  "processing",
  "recovered",
  "refund_required",
  "review_required",
] as const;

/** Every refund state, with every late-payment recovery it can sit beside. */
const paymentRecords: readonly PaymentRecords[] = [
  { name: "none" },
  ...refundStates.flatMap((refundState) =>
    recoveryStates.map((recoveryState) => ({
      name: `${refundState}-${recoveryState ?? "on-time"}`,
      provider: "nexi" as const,
      refundState,
      recoveryState,
    }))
  ),
  {
    name: "review",
    ...holdOutcomeColumns("payment_unconfirmed"),
  },
  {
    name: "unfinished-bank-step",
    failureCode: "payment_unfinished_at_bank_step",
  },
  {
    name: "abandoned",
    ...holdOutcomeColumns("payment_abandoned"),
  },
  { name: "qr-refund", provider: "fio", refundState: "required" },
  { name: "qr-surplus", provider: "fio", transfer: "refund_required" },
  {
    name: "qr-review",
    provider: "fio",
    recoveryState: "review_required",
    transfer: "review_required",
  },
  {
    name: "qr-review-refunded",
    provider: "fio",
    refundState: "refunded",
    recoveryState: "review_required",
    transfer: "refunded",
  },
  {
    name: "money-not-captured",
    provider: "nexi",
    unsettled: "workspace_money_not_captured",
  },
  {
    name: "payment-mismatch",
    provider: "nexi",
    unsettled: "workspace_payment_mismatch",
  },
  {
    name: "payment-partly-refunded",
    provider: "nexi",
    unsettled: "workspace_payment_partly_refunded",
  },
  { name: "withdrawn", withdrawalRefund: 0 },
  { name: "withdrawn-owing", withdrawalRefund: 12_000 },
  { name: "withdrawn-failing", withdrawalRefund: 0, withdrawalFailure: true },
];

type Booking = {
  readonly reservationState: ReservationState;
  readonly paymentState: PaymentState;
  readonly fulfillmentState: FulfillmentState;
  readonly finished: boolean;
};

/** Every combination the reservation table's checks let a row hold. */
const bookings: readonly Booking[] = reservationStates.flatMap(
  (reservationState) =>
    paymentStates.flatMap((paymentState) =>
      fulfillmentStates.flatMap((fulfillmentState) =>
        (fulfillmentState === "fulfilled" ? [true] : [true, false]).map(
          (finished) => ({
            reservationState,
            paymentState,
            fulfillmentState,
            finished,
          })
        )
      )
    )
);

/** One of several payments of a booking. */
type Payment = {
  readonly name: string;
  readonly provider: "nexi" | "fio";
  readonly refundState: PaymentRefundState;
  readonly recoveryState?: LatePaymentRecoveryState;
  /** The QR transfers received for it. */
  readonly transfers?: readonly Transfer[];
};

const payments: readonly Payment[] = [
  ...refundStates.flatMap((refundState) =>
    recoveryStates.map((recoveryState) => ({
      name: `${refundState}-${recoveryState ?? "on-time"}`,
      provider: "nexi" as const,
      refundState,
      recoveryState,
    }))
  ),
  ...(["winner", "refund_required", "refunded"] as const).map((second) => ({
    name: `qr-winner-${second}`,
    provider: "fio" as const,
    refundState: "not_required" as const,
    transfers: ["winner", second] as const,
  })),
];

/** Every pair of payments one booking can have. */
const paymentPairs = payments.flatMap((first, index) =>
  payments.slice(index).map((second) => [first, second] as const)
);

const bookingsWithTwoPayments: readonly Booking[] = [
  {
    reservationState: "confirmed",
    paymentState: "paid",
    fulfillmentState: "fulfilled",
    finished: true,
  },
  {
    reservationState: "cancelled",
    paymentState: "paid",
    fulfillmentState: "fulfilled",
    finished: true,
  },
  {
    reservationState: "held",
    paymentState: "pending",
    fulfillmentState: "not_started",
    finished: false,
  },
];

const describeDelivery = ({ finished, fulfillmentState }: Booking) => {
  if (finished) return "finished";
  return fulfillmentState === "failed"
    ? "first confirmation failed"
    : "unfinished";
};

/**
 * The audience status a booking was in while each status had its own rules,
 * or null for the ones no status held.
 */
const formerProgress = ({
  finished,
  fulfillmentState,
  reservationState,
}: Booking) => {
  const cancelling =
    reservationState === "cancelling" ||
    reservationState === "cancellation_failed";
  if (finished) {
    return cancelling || reservationState === "cancelled" ? null : "complete";
  }
  if (
    fulfillmentState === "failed" ||
    reservationState === "cancellation_failed"
  ) {
    return null;
  }
  return reservationState === "cancelled" || reservationState === "hold_expired"
    ? "cancelled"
    : "in_progress";
};

const describeBooking = (
  booking: Booking,
  records: Pick<PaymentRecords, "name">
) =>
  [
    booking.reservationState,
    booking.paymentState,
    booking.fulfillmentState,
    booking.finished ? "finished" : "unfinished",
    records.name,
  ].join(" / ");

describe.skipIf(!testDatabase)(
  "reservation status over every stored combination on disposable Postgres",
  () => {
    if (!testDatabase) return;
    const { db } = testDatabase;
    const runId = crypto.randomUUID();
    const customerOf = ({ name }: Pick<PaymentRecords, "name">) =>
      DotyposCustomerIdSchema.make(`${name}-status-${runId}`);
    const seeded = new Map<
      string,
      {
        readonly booking: Booking;
        readonly records: Pick<PaymentRecords, "name" | "withdrawalRefund">;
      }
    >();
    let withdrawingAccountId: string | undefined;
    let passOrderId: string | undefined;
    const twoPayments = customerOf({ name: "two-payments" });
    /** Bookings with two payments, by whether one of them owes a refund. */
    const owesRefund = new Map<string, boolean>();

    const bookingRow = (
      booking: Booking,
      id: WorkspaceReservationId,
      customerId: DotyposCustomerId
    ) => ({
      id,
      checkoutAttemptKey: checkoutAttemptKeySchema.make(id),
      dotyposCustomerId: customerId,
      authorAccountId: fixtureReservationAuthorId,
      dotyposReservationId: DotyposReservationIdSchema.make(`booking-${id}`),
      reservationState: booking.reservationState,
      paymentState: booking.paymentState,
      fulfillmentState: booking.fulfillmentState,
      reservationDetails: {
        kind: "cowork" as const,
        entryTier: "open-space" as const,
        coffee: false,
      },
      locale: "en-US" as const,
      paidAt: booking.paymentState === "paid" ? now : null,
      fulfilledAt: booking.finished ? now : null,
      ...(booking.fulfillmentState === "failed" && {
        fulfillmentFailedAt: now,
        fulfillmentFailureCode: "synthetic_failure",
      }),
      ...(booking.fulfillmentState === "awaiting_delivery" && {
        activeCustomerEmailDeliveryId: EmailDeliveryIdSchema.make(
          `delivery-${id}`
        ),
      }),
    });

    const attemptRow = (
      id: string,
      reservationId: WorkspaceReservationId,
      provider: "nexi" | "fio",
      refundState: PaymentRefundState = "not_required"
    ) => ({
      id: paymentAttemptIdSchema.make(id),
      workspaceReservationId: reservationId,
      provider,
      providerOrderId: id,
      state: "paid" as const,
      refundState,
      ...(refundState === "refunded" && {
        refundedAmountValue: 12_000,
        refundedAt: now,
      }),
      amountValue: 12_000,
      amountExponent: 2,
      currency: "CZK",
    });

    const recoveryRow = (
      attemptId: string,
      reservationId: WorkspaceReservationId,
      state: LatePaymentRecoveryState
    ) => {
      const settled = state !== "pending" && state !== "processing";
      return {
        paymentAttemptId: paymentAttemptIdSchema.make(attemptId),
        workspaceReservationId: reservationId,
        originalDotyposReservationId: DotyposReservationIdSchema.make(
          `booking-${reservationId}`
        ),
        state,
        verifiedPaidAt: now,
        completedAt: settled ? now : null,
        failureCode:
          settled && state !== "recovered"
            ? "synthetic_recovery_failure"
            : null,
        recoveredDotyposReservationId:
          state === "recovered"
            ? DotyposReservationIdSchema.make(`recovered-${attemptId}`)
            : null,
      };
    };

    const transferRow = (
      movementId: string,
      attemptId: string,
      reservationId: WorkspaceReservationId,
      disposition: Transfer
    ) => ({
      orderId: standaloneReservationOrderId(reservationId),
      paymentAttemptId: paymentAttemptIdSchema.make(attemptId),
      accountKey: "synthetic-status-account",
      movementId,
      variableSymbol: "984201",
      amountValue: 12_000,
      currency: "CZK",
      bookingDate: "2026-10-05",
      observedAt: now,
      disposition,
      refundedAt: disposition === "refunded" ? now : null,
    });

    /**
     * Payments of a pass order, which has no booking, each owing a refund.
     * They must neither count as a booking's nor hide one.
     */
    const seedPassOrderRefunds = Effect.gen(function* () {
      const [order] = yield* db
        .insert(orders)
        .values({
          kind: "pass-purchase",
          dotyposCustomerId: customerOf({ name: "pass" }),
          paymentState: "paid",
          fulfillmentState: "not_started",
          paidAt: now,
        })
        .returning();
      if (!order) throw new Error("Missing pass order");
      passOrderId = order.id;
      const payments = (["nexi", "fio"] as const).map((provider) => ({
        id: paymentAttemptIdSchema.make(`pass-${provider}-${runId}`),
        orderId: order.id,
        provider,
        providerOrderId: `pass-${provider}-${runId}`,
        state: "paid" as const,
        refundState: "required" as const,
        amountValue: 12_000,
        amountExponent: 2,
        currency: "CZK",
      }));
      yield* db.insert(paymentAttempts).values(payments);
      yield* db.insert(fioPaymentSettlements).values({
        orderId: order.id,
        paymentAttemptId: paymentAttemptIdSchema.make(`pass-fio-${runId}`),
        accountKey: "synthetic-status-account",
        movementId: `pass-${runId}`,
        variableSymbol: "984201",
        amountValue: 12_000,
        currency: "CZK",
        bookingDate: "2026-10-05",
        observedAt: now,
        disposition: "refund_required",
      });
    });

    beforeAll(async () => {
      await Effect.runPromise(seedPassOrderRefunds);
      const accountId = await Effect.runPromise(
        workspaceFixtures(db).customerAccount()
      );
      withdrawingAccountId = accountId;
      for (const records of paymentRecords) {
        const rows = bookings.map((booking) => ({
          booking,
          id: workspaceReservationIdSchema.make(Bun.randomUUIDv7()),
        }));
        for (const { booking, id } of rows)
          seeded.set(id, { booking, records });

        await Effect.runPromise(
          Effect.gen(function* () {
            yield* db.insert(workspaceReservations).values(
              rows.map(({ booking, id }) => ({
                ...bookingRow(booking, id, customerOf(records)),
                failureCode: records.failureCode,
                holdOutcome: records.holdOutcome,
              }))
            );

            const { provider, recoveryState } = records;
            const attemptId = (id: string) => `attempt-${id}`;
            if (provider) {
              yield* db.insert(paymentAttempts).values(
                rows.map(({ id }) => ({
                  ...attemptRow(
                    attemptId(id),
                    id,
                    provider,
                    records.refundState
                  ),
                  ...(records.unsettled && {
                    state: "expired" as const,
                    failureCode: "synthetic_expiry",
                    lastProviderStatus: records.unsettled,
                  }),
                }))
              );
            }
            if (recoveryState) {
              yield* db
                .insert(latePaymentRecoveries)
                .values(
                  rows.map(({ id }) =>
                    recoveryRow(attemptId(id), id, recoveryState)
                  )
                );
            }
            const { transfer } = records;
            if (transfer) {
              yield* db
                .insert(fioPaymentSettlements)
                .values(
                  rows.map(({ id }) =>
                    transferRow(id, attemptId(id), id, transfer)
                  )
                );
            }
            const { withdrawalRefund } = records;
            if (withdrawalRefund !== undefined) {
              yield* db.insert(contractWithdrawals).values(
                rows.map(({ id }) => ({
                  contractKind: "reservation" as const,
                  contractId: id,
                  customerAccountId: accountId,
                  locale: "en-US" as const,
                  contractLabel: "Synthetic booking",
                  submittedAt: now,
                  periodEndsAt: now.add({ hours: 24 }),
                  paidAmountValue: withdrawalRefund,
                  refundAmountValue: withdrawalRefund,
                  ...(records.withdrawalFailure && {
                    receiptFailureCode: "synthetic_receipt_failure",
                  }),
                  amountExponent: 2,
                  currency: "CZK",
                }))
              );
            }
          })
        );
      }

      const pairs = bookingsWithTwoPayments.flatMap((booking) =>
        paymentPairs.map((pair) => ({
          booking,
          pair,
          id: workspaceReservationIdSchema.make(Bun.randomUUIDv7()),
        }))
      );
      for (const { booking, id, pair } of pairs) {
        seeded.set(id, {
          booking,
          records: { name: pair.map(({ name }) => name).join(" + ") },
        });
        owesRefund.set(
          id,
          pair.some(
            ({ refundState, transfers }) =>
              refundState === "required" ||
              transfers?.includes("refund_required")
          )
        );
      }
      const paid = pairs.flatMap(({ id, pair }) =>
        pair.map((payment, index) => ({
          ...payment,
          attemptId: `attempt-${index}-${id}`,
          id,
        }))
      );
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* db
            .insert(workspaceReservations)
            .values(
              pairs.map(({ booking, id }) =>
                bookingRow(booking, id, twoPayments)
              )
            );
          yield* db
            .insert(paymentAttempts)
            .values(
              paid.map(({ attemptId, id, provider, refundState }) =>
                attemptRow(attemptId, id, provider, refundState)
              )
            );
          yield* db
            .insert(latePaymentRecoveries)
            .values(
              paid.flatMap(({ attemptId, id, recoveryState }) =>
                recoveryState ? [recoveryRow(attemptId, id, recoveryState)] : []
              )
            );
          yield* db
            .insert(fioPaymentSettlements)
            .values(
              paid.flatMap(({ attemptId, id, transfers = [] }) =>
                transfers.map((disposition, index) =>
                  transferRow(
                    `${index}-${attemptId}`,
                    attemptId,
                    id,
                    disposition
                  )
                )
              )
            );
        })
      );
    }, 120_000);

    afterAll(async () => {
      const ids = [...seeded.keys()];
      for (const statement of [
        "delete from contract_withdrawals where contract_id = any($1)",
        "delete from late_payment_recoveries where workspace_reservation_id = any($1)",
        "delete from fio_payment_settlements where order_id = any($1)",
        "delete from payment_attempts where workspace_reservation_id = any($1)",
        "delete from workspace_reservations where id = any($1)",
      ]) {
        await testDatabase.pool.query(statement, [ids]);
      }
      if (passOrderId) {
        for (const statement of [
          "delete from fio_payment_settlements where order_id = $1",
          "delete from payment_attempts where order_id = $1",
          "delete from orders where id = $1",
        ]) {
          await testDatabase.pool.query(statement, [passOrderId]);
        }
      }
      if (withdrawingAccountId) {
        await testDatabase.pool.query(
          "delete from customer_accounts where id = $1",
          [withdrawingAccountId]
        );
      }
    }, 120_000);

    const run = <A, E>(
      operation: (
        administration: typeof AdministrationService.Service
      ) => Effect.Effect<A, E>
    ) =>
      Effect.runPromise(
        Effect.flatMap(AdministrationService, operation).pipe(
          Effect.provide(
            AdministrationService.Default.pipe(
              Layer.provide(Layer.mock(RestoredInvoicePlans, {})),
              Layer.provide(WorkspaceReservationRepository.Default),
              Layer.provide(
                Layer.mergeAll(
                  testDatabase.layer,
                  DotyposServiceMock({
                    ...makeInMemoryDotypos({}).service,
                    getCustomer: () => Effect.succeed(Option.none()),
                  }),
                  Layer.succeed(PostHogReservationHistory, {
                    load: () =>
                      Effect.succeed({ kind: "unavailable" } as const),
                  }),
                  PaymentAdministrationServiceMock({
                    loadReservationOrders: () => Effect.succeed([]),
                  }),
                  ReservationAuthorDirectory.Default.pipe(
                    Layer.provide(testDatabase.layer)
                  )
                )
              )
            )
          )
        )
      );

    const progressFilters = ["in_progress", "complete", "cancelled"] as const;

    /** Where a customer's bookings break the rule, and which queues hold them. */
    const checkFilters = async (customerId: DotyposCustomerId) => {
      const list = (status?: AdministrationReservationListStatusFilter) =>
        run((administration) =>
          administration.exportReservations({ customerId, status })
        );
      const found = async (status: AdministrationReservationListStatusFilter) =>
        new Set((await list(status)).map(({ id }) => id));

      const reservations = await list();
      const byProgress = {
        in_progress: await found("in_progress"),
        complete: await found("complete"),
        cancelled: await found("cancelled"),
      };
      const needsAttention = await found("needs_attention");
      const needsRefund = await found("needs_refund");

      const problems = reservations.flatMap(
        ({ id, status, statusNoteCode }) => {
          const stored = seeded.get(id);
          if (!stored) return [`${id} was not seeded`];
          const name = `${describeBooking(stored.booking, stored.records)} shows ${status.code} (${status.group})`;
          const inProgress = progressFilters.filter((filter) =>
            byProgress[filter].has(id)
          );
          return [
            inProgress.length !== 1 &&
              `${name}: in ${inProgress.length} groups [${inProgress}]`,
            status.group === "attention"
              ? !needsAttention.has(id) && `${name}: not in needs_attention`
              : !byProgress[status.group].has(id) &&
                `${name}: found by ${inProgress} instead`,
            needsRefund.has(id) !== (statusNoteCode === "needs_refund") &&
              `${name}: note ${statusNoteCode}, needs_refund ${needsRefund.has(id)}`,
            needsRefund.has(id) &&
              !needsAttention.has(id) &&
              `${name}: owes a refund without needing attention`,
            needsAttention.has(id) &&
              status.group !== "attention" &&
              statusNoteCode === null &&
              `${name}: needs attention without saying why`,
            stored.booking.reservationState === "cancelled" &&
              !byProgress.cancelled.has(id) &&
              `${name}: cancelled, but not found as cancelled`,
          ].filter((problem) => problem !== false);
        }
      );
      return { byProgress, needsRefund, problems, reservations };
    };

    test.each(
      paymentRecords.map((records) => [records.name, records] as const)
    )(
      "the status shown is the filter that finds it, with payment records: %s",
      async (_name, records) => {
        const { problems, reservations } = await checkFilters(
          customerOf(records)
        );
        expect(reservations).toHaveLength(bookings.length);
        expect(problems).toEqual([]);
      },
      60_000
    );

    test.each([
      "money-not-captured",
      "payment-mismatch",
      "payment-partly-refunded",
    ])(
      "staff see every booking with a payment of this kind: %s",
      async (name) => {
        const reservations = await run((administration) =>
          administration.exportReservations({
            customerId: customerOf({ name }),
            status: "needs_attention",
          })
        );
        expect(reservations).toHaveLength(bookings.length);
        expect(
          new Set(reservations.map(({ statusNoteCode }) => statusNoteCode))
        ).toEqual(new Set(["payment_review"]));
      },
      60_000
    );

    test("a refund owed on a pass order doesn't hide that a booking's late payment was refunded", async () => {
      const reservations = await run((administration) =>
        administration.exportReservations({
          customerId: customerOf({ name: "refunded-refund_required" }),
          status: "cancelled",
        })
      );
      const cancelled = reservations.filter(
        ({ id }) => seeded.get(id)?.booking.reservationState === "cancelled"
      );
      expect(cancelled.length).toBeGreaterThan(0);
      expect(new Set(cancelled.map(({ status }) => status.code))).toEqual(
        new Set(["refunded"])
      );
    });

    test("the status shown is the filter that finds it, with two payments", async () => {
      const { needsRefund, problems, reservations } =
        await checkFilters(twoPayments);
      expect(reservations).toHaveLength(owesRefund.size);
      expect(problems).toEqual([]);
      // Either payment can owe it.
      const owing = [...owesRefund].flatMap(([id, owes]) => (owes ? [id] : []));
      expect([...needsRefund].sort()).toEqual(owing.sort());
    }, 60_000);

    test.each([
      undefined,
      ...progressFilters,
      "needs_attention",
      "needs_refund",
    ] as const)(
      "pages through every booking once, by filter: %s",
      async (status) => {
        for (const sort of ["created", "status"] as const) {
          const input = {
            customerId: twoPayments,
            direction: "asc",
            sort,
            status,
          } as const;
          const all = await run((administration) =>
            administration.exportReservations(input)
          );
          const listPage = (page: number) =>
            run((administration) =>
              administration.listReservations({ ...input, page, pageSize: 97 })
            );
          const first = await listPage(1);
          const paged = [...first.items];
          for (let page = 2; page <= first.pageCount; page++) {
            paged.push(...(await listPage(page)).items);
          }
          expect(first.total).toBe(all.length);
          expect(paged.map(({ id }) => id)).toEqual(all.map(({ id }) => id));
        }
      },
      60_000
    );

    test("campaign audiences gain and lose only the bookings meant to move", async () => {
      const moves = new Set<string>();
      for (const records of paymentRecords) {
        const { byProgress, reservations } = await checkFilters(
          customerOf(records)
        );
        for (const { id } of reservations) {
          const stored = seeded.get(id);
          if (!stored) throw new Error(`${id} was not seeded`);
          const { booking } = stored;
          const before = formerProgress(booking);
          for (const status of progressFilters) {
            const now = byProgress[status].has(id);
            if (now === (before === status)) continue;
            const reason =
              stored.records.withdrawalRefund === undefined
                ? booking.reservationState
                : "withdrawn";
            moves.add(
              `${status} ${now ? "gains" : "loses"} ${reason}, ${describeDelivery(booking)}`
            );
          }
        }
      }
      expect([...moves].sort()).toEqual([
        "cancelled gains cancelled, finished",
        "cancelled gains cancelled, first confirmation failed",
        "cancelled gains hold_expired, first confirmation failed",
        "cancelled gains withdrawn, finished",
        "cancelled gains withdrawn, first confirmation failed",
        "cancelled gains withdrawn, unfinished",
        "complete loses withdrawn, finished",
        "in_progress gains cancellation_failed, finished",
        "in_progress gains cancellation_failed, first confirmation failed",
        "in_progress gains cancellation_failed, unfinished",
        "in_progress gains cancelling, finished",
        "in_progress gains cancelling, first confirmation failed",
        "in_progress gains confirmed, first confirmation failed",
        "in_progress gains confirming, first confirmation failed",
        "in_progress gains creating_hold, first confirmation failed",
        "in_progress gains draft, first confirmation failed",
        "in_progress gains held, first confirmation failed",
        "in_progress loses withdrawn, unfinished",
      ]);
    }, 60_000);

    test.each(
      paymentRecords.map((records) => [records.name, records] as const)
    )(
      "sorts by the status shown, with payment records: %s",
      async (_name, records) => {
        const labels = (
          await run((administration) =>
            administration.exportReservations({
              customerId: customerOf(records),
              direction: "asc",
              sort: "status",
            })
          )
        ).map(({ status }) => status.label);
        // One unbroken run per status, whatever the database's collation.
        const runs = labels.filter(
          (label, index) => label !== labels[index - 1]
        );
        expect(runs).toEqual([...new Set(runs)]);
      },
      60_000
    );

    test("finds a held booking whose payment needs a review, by filter and by alert", async () => {
      const count = () =>
        run((administration) =>
          administration.countReservationsNeedingAttention()
        );
      const records = paymentRecords.find(({ name }) => name === "review");
      if (!records) throw new Error("Missing payment records");
      const underReview = (
        await run((administration) =>
          administration.exportReservations({
            customerId: customerOf(records),
            status: "needs_attention",
          })
        )
      ).filter(
        // A failed delivery would keep the booking in the count by itself.
        ({ status, statusNoteCode }) =>
          status.code === "payment_pending" &&
          statusNoteCode === "payment_review"
      );
      expect(underReview.length).toBeGreaterThan(0);

      const before = await count();
      await testDatabase.pool.query(
        "update workspace_reservations set failure_code = null where id = any($1)",
        [underReview.map(({ id }) => id)]
      );
      expect(before - (await count())).toBe(underReview.length);
    });
  }
);
