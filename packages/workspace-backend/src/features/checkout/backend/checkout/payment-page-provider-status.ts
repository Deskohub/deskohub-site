import type { PaymentPageProviderObservation } from "@deskohub/workspace-domain/features/checkout/payment-page-provider-observation";
import { Context, Duration, Effect, Layer } from "effect";
import type { WorkspaceReservation } from "../../../reservation/backend/workspace-reservation.repository";
import {
  type PaymentProvider,
  type PaymentProviderAdapter,
  PaymentProviders,
} from "../payment/payment-provider";
import type { PaymentAttempt } from "../repositories/payment-attempt.repository";

interface IPaymentPageProviderStatus {
  /**
   * Reads the provider order of the reservation's attempt once, within
   * `observationTimeout`.
   */
  readonly observe: (input: {
    readonly attempt: Pick<PaymentAttempt, "provider" | "providerOrderId">;
    readonly reservation: Pick<WorkspaceReservation, "correlationId">;
  }) => Effect.Effect<PaymentPageProviderObservation>;
}

export class PaymentPageProviderStatus extends Context.Service<
  PaymentPageProviderStatus,
  IPaymentPageProviderStatus
>()("@deskohub-workspace/checkout/PaymentPageProviderStatus") {
  static withVerificationTimeout = (timeout: Duration.Duration) =>
    this.withProviderLookup(
      timeout,
      Effect.map(
        PaymentProviders,
        (providers) => (provider: PaymentProvider) =>
          providers.activeProviders.includes(provider)
            ? providers.forAttempt(provider).lookup
            : undefined
      )
    );

  static withProviderLookup = <E, R>(
    timeout: Duration.Duration,
    getLookup: Effect.Effect<
      (
        provider: PaymentProvider
      ) => PaymentProviderAdapter["lookup"] | undefined,
      E,
      R
    >
  ) =>
    Layer.effect(
      this,
      Effect.gen(function* () {
        const lookupFor = yield* getLookup;
        const observationTimeout = Duration.sum(timeout, Duration.seconds(1));
        return {
          observe: Effect.fn("PaymentPageProviderStatus.observe")(
            function* ({ attempt, reservation }) {
              if (attempt.provider === "internal" || attempt.provider === "fio")
                return "inactive" as const;
              const lookup = lookupFor(attempt.provider);
              if (lookup === undefined) return "inactive" as const;
              if (!attempt.providerOrderId) return "unknown" as const;
              return yield* lookup({
                providerOrderId: attempt.providerOrderId,
                correlationId: reservation.correlationId,
              }).pipe(
                Effect.map((order) =>
                  order.hasActivity
                    ? ("activity" as const)
                    : ("no_activity" as const)
                ),
                Effect.timeout(observationTimeout),
                Effect.catch((cause) =>
                  Effect.logWarning(
                    "Payment page provider status unavailable",
                    { cause }
                  ).pipe(Effect.as("unknown" as const))
                )
              );
            },
            (effect) =>
              effect.pipe(
                Effect.tap((observation) =>
                  Effect.annotateCurrentSpan({ observation })
                )
              )
          ),
        };
      })
    );
}
