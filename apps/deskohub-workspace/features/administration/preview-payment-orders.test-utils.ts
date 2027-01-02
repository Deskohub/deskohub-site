import { Effect } from "effect";
import type { RootDatabaseClient } from "@/db/database-client";
import { paymentAttempts } from "@/db/schema";
import { paymentAttemptIdSchema } from "@/features/checkout/checkout-identifiers";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import { standaloneReservationOrderId } from "@/features/reservation/reservation-order-id.test-utils";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";

/** Both attempts belong to the same order. Only the Nexi attempt should be visible in the Nexi ledger. */
export const insertPreviewPaymentOrders = (
  db: RootDatabaseClient,
  reservationId: WorkspaceReservationId
) =>
  Effect.gen(function* () {
    yield* workspaceFixtures(db).reservation({
      stage: { reservation: "confirmed", payment: "paid" },
      overrides: { id: reservationId },
    });
    const row = (
      provider: "nexi" | "mock",
      day: string,
      amountValue: number
    ) => {
      const createdAt = Temporal.Instant.from(day);
      return {
        id: paymentAttemptIdSchema.make(`attempt-${provider}-${reservationId}`),
        workspaceReservationId: reservationId,
        orderId: standaloneReservationOrderId(reservationId),
        provider,
        providerOrderId: `preview-${provider}-${reservationId}`,
        state: "paid" as const,
        amountValue,
        amountExponent: 2,
        currency: "CZK" as const,
        createdAt,
        providerOrderCreatedAt: createdAt,
      };
    };
    const nexi = row("nexi", "2001-10-04T10:00:00Z", 7500);
    const mock = row("mock", "2001-10-05T10:00:00Z", 9900);
    yield* db.insert(paymentAttempts).values([nexi, mock]);
    return {
      nexiOrderId: nexi.providerOrderId,
      mockOrderId: mock.providerOrderId,
    };
  });
