import type { NexiOrderId } from "@deskohub/nexi";
import { testEmailAddress } from "@deskohub/test-email";
import { normalizedCoworkReservationOrderSchema } from "@deskohub/workspace-domain/features/reservation/normalized-reservation-order";
import { Effect, Layer, Schema } from "effect";
import type { WorkspaceReservationRow } from "@/db/schema";
import type { CustomerAccountId } from "@/features/account/customer-account";
import { makeAccountingDocumentSnapshot } from "@/features/accounting/accounting-document-snapshot";
import { AccountingSnapshotKeyService } from "@/features/accounting/backend/accounting-snapshot-key.service";
import { testAccountingStorage } from "@/features/accounting/backend/accounting-storage.test-utils";
import { PaymentLifecycleRepository } from "@/features/checkout/backend/repositories/payment-lifecycle.repository";
import { buildCoworkReservationQuote } from "@/features/checkout/checkout-quote.test-utils";
import { makeDiscountCommitment } from "@/features/discounts/commitment";
import { requireValue } from "@/shared/testing/require-value.test-utils";
import type { WorkspacePostgresTestDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { standaloneReservationOrderId } from "../reservation-order-id.test-utils";
import { WorkspaceReservationRepository } from "./workspace-reservation.repository";

const quote = buildCoworkReservationQuote({
  coffee: false,
  entryTier: "open-space",
});

/** Card payments of Open Space bookings, in the payment tables. */
export const coworkCardPayments = (
  postgres: WorkspacePostgresTestDatabase,
  newProviderOrderId: () => NexiOrderId
) => {
  const layer = PaymentLifecycleRepository.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        WorkspaceReservationRepository.Default,
        testAccountingStorage(
          postgres.layer,
          AccountingSnapshotKeyService.Default
        )
      ).pipe(Layer.provideMerge(postgres.layer))
    )
  );

  return {
    /** Starts the hold's only card payment, as the Pay page does. */
    start: (row: WorkspaceReservationRow) =>
      PaymentLifecycleRepository.pipe(
        Effect.flatMap((lifecycle) =>
          lifecycle.createPendingProviderAttempt({
            provider: "nexi",
            orderId: standaloneReservationOrderId(row.id),
            providerOrderId: newProviderOrderId(),
            amount: quote.payment.expectedPrice,
            commitment: makeDiscountCommitment({
              product: { kind: "cowork", tier: "open-space" },
              firstServiceDate: "2099-06-10",
              applications: [],
            }),
            locale: "en-US",
            accountingSnapshot: makeAccountingDocumentSnapshot({
              workspaceReservationId: row.id,
              dotyposReservationId: requireValue(
                row.dotyposReservationId,
                "Dotypos hold"
              ),
              dotyposCustomerId: requireValue(
                row.dotyposCustomerId,
                "Dotypos customer"
              ),
              locale: "en-US",
              prepared: {
                kind: "cowork",
                reservation: Schema.decodeUnknownSync(
                  normalizedCoworkReservationOrderSchema
                )({
                  kind: "cowork",
                  entryTier: "open-space",
                  date: "2099-06-10",
                  coffee: false,
                  name: "Ada Lovelace",
                  email: testEmailAddress("ada"),
                  phone: "+420777777777",
                }),
                quote,
              },
            }),
          })
        ),
        Effect.provide(layer)
      ),
    /** Records the customer's payment, as the bank's notification does. */
    complete: (row: WorkspaceReservationRow) =>
      PaymentLifecycleRepository.pipe(
        Effect.flatMap((lifecycle) =>
          lifecycle.markPaid({
            id: requireValue(row.activePaymentAttemptId, "payment"),
            orderId: standaloneReservationOrderId(row.id),
            paidAt: Temporal.Now.instant(),
          })
        ),
        Effect.provide(layer)
      ),
    /** Deletes the accounts' payments, so their bookings can be deleted. */
    forget: async (authors: readonly CustomerAccountId[]) => {
      const ids =
        "(select id from workspace_reservations where author_account_id = any($1))";
      for (const statement of [
        "update workspace_reservations set active_payment_attempt_id = null where author_account_id = any($1)",
        // Snapshots may only be deleted once their attempt is terminal.
        `update payment_attempts set state = 'expired', failure_code = 'synthetic_cleanup' where workspace_reservation_id in ${ids}`,
        `delete from accounting_document_snapshots where workspace_reservation_id in ${ids}`,
        `delete from payment_attempts where workspace_reservation_id in ${ids}`,
      ]) {
        await postgres.pool.query(statement, [authors]);
      }
    },
  };
};
