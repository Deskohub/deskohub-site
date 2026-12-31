import type { PreviewReservationHostSpec } from "@deskohub/workspace-backend/features/customer-api/preview-reservation-host.test-utils";
import { Effect } from "effect";
import type { RootDatabaseClient } from "@/db/database-client";
import { paymentAttempts } from "@/db/schema";
import { paymentAttemptIdSchema } from "@/features/checkout/checkout-identifiers";
import { standaloneReservationOrderId } from "@/features/reservation/reservation-order-id.test-utils";
import {
  syntheticDotyposCustomerId,
  workspaceFixtures,
} from "@/shared/testing/workspace-fixtures.test-utils";

export interface PreviewReservationSpec extends PreviewReservationHostSpec {
  readonly priceMinor: number;
  readonly authorLinked?: boolean;
}

export const seedPreviewReservation = async (
  db: RootDatabaseClient,
  spec: PreviewReservationSpec
) => {
  const customerId = syntheticDotyposCustomerId(spec.label);
  const fixtures = workspaceFixtures(db);
  const createdAt = Temporal.Instant.from("2099-05-31T10:00:00Z");

  const author = await Effect.runPromise(
    fixtures.account(`host-${spec.prNumber}-author`, {
      linkedCustomer: spec.authorLinked === false ? undefined : customerId,
    })
  );

  const attemptId = paymentAttemptIdSchema.make(crypto.randomUUID());
  const reservation = await Effect.runPromise(
    fixtures.reservation({
      stage: {
        reservation: "confirmed",
        payment: "paid",
        fulfillment: "fulfilled",
      },
      author: author.accountId,
      customer: customerId,
      at: createdAt,
      overrides: { activePaymentAttemptId: attemptId },
    })
  );
  await Effect.runPromise(
    db.insert(paymentAttempts).values({
      id: attemptId,
      orderId: standaloneReservationOrderId(reservation.id),
      workspaceReservationId: reservation.id,
      provider: "nexi",
      providerOrderId: `prov-${spec.label}-${attemptId}`,
      state: "paid",
      amountValue: spec.priceMinor,
      amountExponent: 2,
      currency: "CZK",
      lastProviderStatus: "AUTHORIZED",
      providerOrderCreatedAt: createdAt,
      createdAt,
      updatedAt: createdAt,
    })
  );
  return { author, reservation };
};
