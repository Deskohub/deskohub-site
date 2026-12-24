import { mock } from "bun:test";
import { type Duration, Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { standaloneReservationOrderId } from "@/features/reservation/reservation-order-id.test-utils";
import type { PaymentAttempt } from "../repositories/payment-attempt.repository";
import { QrPaymentRepository } from "../repositories/qr-payment.repository";
import {
  type PaymentPageProviderObservation,
  PaymentPageProviderStatus,
} from "./payment-page-provider-status";

export const testReservationPaymentWindow = (
  expiresAt?: Temporal.Instant,
  card: PaymentAttempt | null = null
) =>
  Layer.mock(QrPaymentRepository, {
    findCardAttempt: () => Effect.succeed(card),
    findPaymentWindow: (reservationId) =>
      Effect.succeed(
        expiresAt
          ? {
              orderId: standaloneReservationOrderId(reservationId),
              accountKey: "synthetic-account",
              expiresAt,
              cardAttemptId: card?.id ?? null,
              qrAttemptId: null,
            }
          : null
      ),
  });

/**
 * The provider status of every payment page reads as `observation`;
 * `observe` records each lookup. `unknown` stands for a provider that can't
 * be asked, which leaves the provisional reopening window in charge.
 * `answersAfter` advances the test clock by that much before the answer, as
 * a slow provider would.
 */
export const observePaymentPagesAs = (
  observation: PaymentPageProviderObservation,
  options: { readonly answersAfter?: Duration.Input } = {}
) => {
  const { answersAfter } = options;
  const observe = mock(
    (_input: Parameters<PaymentPageProviderStatus["Service"]["observe"]>[0]) =>
      answersAfter === undefined
        ? Effect.succeed(observation)
        : TestClock.adjust(answersAfter).pipe(Effect.as(observation))
  );
  return {
    observe,
    layer: Layer.succeed(PaymentPageProviderStatus, { observe }),
  };
};
