import { NEXI_HPP_REQUEST_NOT_SENT_STATUS } from "@deskohub/workspace-domain/features/checkout/payment-fallback";
import { Context, Effect, Layer } from "effect";
import type { WorkspaceReservation } from "../../../reservation/backend/workspace-reservation.repository";
import {
  type PaymentProvider,
  type PaymentProviderAdapter,
  PaymentProviders,
} from "../payment/payment-provider";
import { checkoutPaymentProviderMode } from "../payment/payment-provider-selection";
import type { PaymentAttempt } from "../repositories/payment-attempt.repository";
import { PaymentRetryUnavailableError } from "./payment-retry-unavailable";

/**
 * What the provider says about the payment a retry would replace:
 * - `ended_unpaid`: no amount was authorized or captured, and every
 *   operation is a declined or abandoned authorization or capture (or there
 *   is none). Its page may still be open when it has no operation; a payment
 *   made there after the retry's own is refunded by late-payment recovery.
 * - `may_settle`: any other operation (a payment under way or done, a void,
 *   a refund, one of unknown type or result) or any amount: money may move,
 *   so no retry starts.
 * - `no_provider_order`: the attempt names no provider order, which a
 *   payment attempt that reached its terminal state never lacks.
 */
export type PaymentRetryProviderState =
  | "ended_unpaid"
  | "may_settle"
  | "no_provider_order";

interface IPaymentRetryProviderCheck {
  /**
   * Asks the provider, now, whether the attempt's payment ended without
   * moving money. A lookup that fails fails the check, so a retry never
   * starts on a payment nobody could read.
   */
  readonly check: (input: {
    readonly attempt: Pick<
      PaymentAttempt,
      | "provider"
      | "providerOrderId"
      | "unpaidOutcome"
      | "lastProviderStatus"
      | "securityToken"
      | "providerRedirectUrl"
      | "amount"
    >;
    readonly reservation: Pick<WorkspaceReservation, "correlationId">;
  }) => Effect.Effect<PaymentRetryProviderState, PaymentRetryUnavailableError>;
}

/**
 * The provider gate in front of every payment retry. It is the one place
 * that decides, so cancelling the provider's page first can replace it.
 */
export class PaymentRetryProviderCheck extends Context.Service<
  PaymentRetryProviderCheck,
  IPaymentRetryProviderCheck
>()("@deskohub-workspace/checkout/PaymentRetryProviderCheck") {
  static Default = this.withLookup(
    Effect.map(
      PaymentProviders,
      (providers) => (provider: PaymentProvider) =>
        providers.activeProviders.includes(provider)
          ? providers.forAttempt(provider).lookup
          : undefined
    ),
    Effect.map(checkoutPaymentProviderMode, (mode) => mode === "fallback")
  );

  static withLookup<E, R>(
    loadLookup: Effect.Effect<
      (
        provider: PaymentProvider
      ) => PaymentProviderAdapter["lookup"] | undefined,
      E,
      R
    >,
    allowConnectionFallback: Effect.Effect<boolean, E, R> = Effect.succeed(
      false
    )
  ) {
    return Layer.effect(
      PaymentRetryProviderCheck,
      Effect.gen(function* () {
        const lookupFor = yield* loadLookup;
        const connectionFallback = yield* allowConnectionFallback;
        return PaymentRetryProviderCheck.of({
          check: Effect.fn("PaymentRetryProviderCheck.check")(function* ({
            attempt,
            reservation,
          }) {
            if (!attempt.providerOrderId) return "no_provider_order" as const;
            if (attempt.provider === "internal" || attempt.provider === "fio") {
              return yield* new PaymentRetryUnavailableError({
                message: "The original payment provider is inactive.",
              });
            }
            const markedForFallback =
              attempt.provider === "nexi" &&
              attempt.unpaidOutcome === "fallback_eligible";
            const requestNotSent =
              attempt.provider === "nexi" &&
              (markedForFallback ||
                attempt.unpaidOutcome === "request_not_sent") &&
              attempt.lastProviderStatus === NEXI_HPP_REQUEST_NOT_SENT_STATUS &&
              attempt.securityToken === null &&
              attempt.providerRedirectUrl === null;
            // Nobody got a page of it, so it is unpaid once the provider
            // holds no order for it.
            const withoutPage =
              attempt.provider === "nexi" &&
              !markedForFallback &&
              attempt.securityToken === null &&
              attempt.providerRedirectUrl === null;
            if (connectionFallback && markedForFallback && requestNotSent) {
              return "ended_unpaid" as const;
            }
            const lookup = lookupFor(attempt.provider);
            if (!lookup) {
              return yield* new PaymentRetryUnavailableError({
                message: "The original payment provider is inactive.",
              });
            }
            const order = yield* lookup({
              providerOrderId: attempt.providerOrderId,
              correlationId: reservation.correlationId,
              ...(markedForFallback && { expectedAmount: attempt.amount }),
            }).pipe(
              Effect.catch((cause) =>
                (requestNotSent || withoutPage) && cause.notFound
                  ? Effect.undefined
                  : Effect.fail(
                      new PaymentRetryUnavailableError({
                        message: "The payment provider could not be asked.",
                        cause,
                      })
                    )
              )
            );
            if (!order) return "ended_unpaid" as const;
            const canRetry = markedForFallback
              ? order.canFallback
              : order.canRetry;
            const state = canRetry ? "ended_unpaid" : "may_settle";
            // Operation types and results only; never ids or tokens.
            yield* Effect.logInfo("Payment retry provider state read", {
              state,
              ...order.diagnostics,
            });
            return state;
          }),
        });
      })
    );
  }
}
