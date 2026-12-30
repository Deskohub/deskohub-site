import { testEmailAddress } from "@deskohub/test-email";
import { normalizedCoworkReservationOrderSchema } from "@deskohub/workspace-domain/features/reservation/normalized-reservation-order";
import { Effect, Schema } from "effect";
import {
  checkoutSessionIdSchema,
  paymentAttemptIdSchema,
} from "@/features/checkout/checkout-identifiers";
import { buildCoworkReservationQuote } from "@/features/checkout/checkout-quote.test-utils";
import type { CheckoutSummaryChangedKeys } from "@/features/checkout/checkout-summary";
import type { Locale } from "@/features/i18n";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { TestSealedStateKeys } from "@/shared/testing/sealed-state-keys.test-utils";
import { type Instant, instantStringSchema } from "@/shared/utils/temporal";
import {
  buildSignedPayState,
  type SignedPayState,
  sealPayState,
} from "./pay-state";

export const syntheticPayStateOrderId = workspaceReservationIdSchema.make(
  "0198c1a2-61c4-7e64-83f3-b3b69dc0dac5"
);

/** The attempt a synthetic order-bound state retries. */
const syntheticRetriedAttemptId = "retried-attempt-id";

/** The stored hold deadline synthetic Pay states sign. */
export const syntheticHoldExpiresAt: Instant = instantStringSchema.make(
  "2099-07-01T10:08:00.000Z"
);

/** `state` as a token issued before Pay states signed the hold deadline. */
export const withoutPayStateHoldExpiry = (
  state: SignedPayState
): SignedPayState => {
  const { holdExpiresAt: _signed, ...signedBefore } = state;
  return signedBefore;
};

export const syntheticChangedKeys: CheckoutSummaryChangedKeys = {
  sectionKeys: ["order"],
  itemKeys: ["product:cowork:basic"],
};

/**
 * Seals a cowork Pay state with the test key ring. `issuedAt` far enough in
 * the past yields an expired token.
 */
export const sealSyntheticPayStateToken = (input?: {
  readonly locale?: Locale;
  readonly changedKeys?: CheckoutSummaryChangedKeys;
  readonly issuedAt?: Temporal.Instant;
  /** Seal an order-bound (payment retry) state instead of a session one. */
  readonly orderBound?: boolean;
  /** Seals it as a token issued before Pay states signed the hold deadline. */
  readonly withoutHoldExpiry?: true;
}) => {
  const reservation = Schema.decodeUnknownSync(
    normalizedCoworkReservationOrderSchema
  )({
    kind: "cowork",
    entryTier: "basic",
    coffee: false,
    date: "2099-08-04",
    name: "Ada Lovelace",
    email: testEmailAddress("ada"),
    phone: "+420777000111",
  });
  return Effect.runPromise(
    buildSignedPayState(
      {
        locale: input?.locale ?? "en-US",
        reservation,
        quote: buildCoworkReservationQuote(reservation),
        orderId: syntheticPayStateOrderId,
        bookedAt: instantStringSchema.make("2099-07-01T09:58:00.000Z"),
        holdExpiresAt: syntheticHoldExpiresAt,
        ...(input?.orderBound
          ? {
              binding: "order" as const,
              retriedAttemptId: paymentAttemptIdSchema.make(
                syntheticRetriedAttemptId
              ),
            }
          : {
              checkoutSessionId: checkoutSessionIdSchema.make(
                "checkout-session-id"
              ),
            }),
        changedKeys: input?.changedKeys,
      },
      { issuedAt: input?.issuedAt }
    ).pipe(
      Effect.flatMap((state) =>
        sealPayState(
          input?.withoutHoldExpiry ? withoutPayStateHoldExpiry(state) : state
        )
      ),
      Effect.provide(TestSealedStateKeys)
    )
  );
};
