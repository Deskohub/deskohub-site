import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import { RestoredInvoicePlans } from "@deskohub/workspace-backend/features/accounting/backend/restored-invoice-plan";
import "@/shared/testing/workspace-test-env";

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  DotyposCustomerIdSchema,
  DotyposReservationIdSchema,
} from "@deskohub/dotypos";
import { DotyposServiceMock } from "@deskohub/dotypos/backend/service.mock";
import { EmailDeliveryIdSchema } from "@deskohub/email";
import type { AdministrationReservationListStatusFilter } from "@deskohub/workspace-admin-api";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Effect, Layer, Option } from "effect";
import {
  contractWithdrawals,
  type FulfillmentState,
  fioPaymentSettlements,
  fulfillmentStates,
  type LatePaymentRecoveryState,
  latePaymentRecoveries,
  type PaymentRefundState,
  type PaymentState,
  paymentAttempts,
  paymentStates,
  type ReservationState,
  reservationStates,
  workspaceReservations,
} from "@/db/schema";
import { ReservationAuthorDirectory } from "@/features/account";
import {
  checkoutAttemptKeySchema,
  paymentAttemptIdSchema,
} from "@/features/checkout/checkout-identifiers";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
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

/** What else is stored about a booking's payment, besides its own states. */
type PaymentRecords = {
  readonly name: string;
  readonly failureCode?: string;
  readonly provider?: "nexi" | "fio";
  readonly refundState?: PaymentRefundState;
  readonly recoveryState?: LatePaymentRecoveryState;
  /** A second QR transfer, which its payment attempt doesn't carry. */
  readonly surplusTransfer?: true;
  /** The customer withdrew; the amount owed until the booking is cancelled. */
  readonly withdrawalRefund?: number;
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
    failureCode: "payment_outcome_unconfirmed_before_cleanup",
  },
  {
    name: "unfinished-bank-step",
    failureCode: "payment_unfinished_at_bank_step",
  },
  {
    name: "abandoned",
    failureCode: "payment_abandoned_after_provider_cutoff",
  },
  { name: "qr-refund", provider: "fio", refundState: "required" },
  { name: "qr-surplus", provider: "fio", surplusTransfer: true },
  { name: "withdrawn", withdrawalRefund: 0 },
  { name: "withdrawn-owing", withdrawalRefund: 12_000 },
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

const describeBooking = (booking: Booking, records: PaymentRecords) =>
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
    const customerOf = ({ name }: PaymentRecords) =>
      DotyposCustomerIdSchema.make(`${name}-status-${runId}`);
    const seeded = new Map<
      string,
      { readonly booking: Booking; readonly records: PaymentRecords }
    >();
    let withdrawingAccountId: string | undefined;

    beforeAll(async () => {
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
                id,
                checkoutAttemptKey: checkoutAttemptKeySchema.make(id),
                dotyposCustomerId: customerOf(records),
                authorAccountId: fixtureReservationAuthorId,
                dotyposReservationId: DotyposReservationIdSchema.make(
                  `booking-${id}`
                ),
                reservationState: booking.reservationState,
                paymentState: booking.paymentState,
                fulfillmentState: booking.fulfillmentState,
                reservationDetails: {
                  kind: "cowork",
                  entryTier: "open-space",
                  coffee: false,
                },
                locale: "en-US",
                failureCode: records.failureCode,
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
              }))
            );

            const { provider } = records;
            const attemptId = (id: string) =>
              paymentAttemptIdSchema.make(`attempt-${id}`);
            if (provider) {
              yield* db.insert(paymentAttempts).values(
                rows.map(({ id }) => ({
                  id: attemptId(id),
                  workspaceReservationId: id,
                  provider,
                  providerOrderId: id,
                  state: "paid" as const,
                  refundState: records.refundState ?? "not_required",
                  ...(records.refundState === "refunded" && {
                    refundedAmountValue: 12_000,
                    refundedAt: now,
                  }),
                  amountValue: 12_000,
                  amountExponent: 2,
                  currency: "CZK",
                }))
              );
            }
            const { recoveryState } = records;
            if (recoveryState) {
              const settled =
                recoveryState !== "pending" && recoveryState !== "processing";
              yield* db.insert(latePaymentRecoveries).values(
                rows.map(({ id }) => ({
                  paymentAttemptId: attemptId(id),
                  workspaceReservationId: id,
                  originalDotyposReservationId: DotyposReservationIdSchema.make(
                    `booking-${id}`
                  ),
                  state: recoveryState,
                  verifiedPaidAt: now,
                  completedAt: settled ? now : null,
                  failureCode:
                    settled && recoveryState !== "recovered"
                      ? "synthetic_recovery_failure"
                      : null,
                  recoveredDotyposReservationId:
                    recoveryState === "recovered"
                      ? DotyposReservationIdSchema.make(`recovered-${id}`)
                      : null,
                }))
              );
            }
            if (records.surplusTransfer) {
              yield* db.insert(fioPaymentSettlements).values(
                rows.map(({ id }) => ({
                  orderId: standaloneReservationOrderId(id),
                  paymentAttemptId: attemptId(id),
                  accountKey: "synthetic-status-account",
                  movementId: id,
                  variableSymbol: "984201",
                  amountValue: 12_000,
                  currency: "CZK",
                  bookingDate: "2026-10-05",
                  observedAt: now,
                  disposition: "refund_required" as const,
                }))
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
                  amountExponent: 2,
                  currency: "CZK",
                }))
              );
            }
          })
        );
      }
    }, 120_000);

    afterAll(async () => {
      const ids = [...seeded.keys()];
      for (const statement of [
        "delete from contract_withdrawals where contract_id = any($1)",
        "delete from late_payment_recoveries where workspace_reservation_id = any($1)",
        "delete from fio_payment_settlements where movement_id = any($1)",
        "delete from payment_attempts where workspace_reservation_id = any($1)",
        "delete from workspace_reservations where id = any($1)",
      ]) {
        await testDatabase.pool.query(statement, [ids]);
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

    test.each(
      paymentRecords.map((records) => [records.name, records] as const)
    )(
      "the status shown is the filter that finds it, with payment records: %s",
      async (_name, records) => {
        const customerId = customerOf(records);
        const list = (status?: AdministrationReservationListStatusFilter) =>
          run((administration) =>
            administration.exportReservations({ customerId, status })
          );
        const found = async (
          status: AdministrationReservationListStatusFilter
        ) => new Set((await list(status)).map(({ id }) => id));

        const reservations = await list();
        expect(reservations).toHaveLength(bookings.length);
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
              stored.booking.reservationState === "cancelled" &&
                !byProgress.cancelled.has(id) &&
                `${name}: cancelled, but not found as cancelled`,
            ].filter((problem) => problem !== false);
          }
        );

        expect(problems).toEqual([]);
      },
      60_000
    );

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
