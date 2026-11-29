import {
  checkoutSummaryChangedKeysSchema,
  checkoutSummarySchema,
} from "@deskohub/workspace-domain/features/checkout/checkout-summary";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  Caller,
  type ContinueReservationPaymentRequest,
  type PaymentAnalytics,
  PayStateRejected,
  type SubmitReservationRequest,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Schema } from "effect";
import { collectCacheInvalidation } from "../../shared/cache-invalidation";
import { ReferralReleaseGate } from "../referrals/referral-release-gate";
import { RememberedReferral } from "../referrals/remembered-referral.service";
import { WorkspaceTableUnavailableError } from "../reservation/backend/workspace-availability.service";
import type { ICheckoutAnalytics } from "./backend/analytics/checkout-analytics.service";
import { CheckoutService } from "./backend/checkout/checkout.service";
import { makePaymentSubmitLegalEvidence } from "./backend/checkout/payment-submit-evidence";
import {
  makePublicReservationPaymentAccount,
  readAuthorPaymentWindow,
} from "./backend/checkout/public-reservation-payment-window";
import { submitReservation } from "./backend/checkout/submit-reservation";
import { checkoutDiscountRuntime } from "./checkout-discount-runtime";
import {
  checkoutPaymentMode,
  checkoutPaymentRuntime,
  getCheckoutUrls,
} from "./checkout-payment-runtime";

const paymentAnalytics = (
  events: (typeof PaymentAnalytics.Type)[]
): ICheckoutAnalytics => {
  const collect =
    (kind: "started" | "completed"): ICheckoutAnalytics["paymentStarted"] =>
    ({ attempt, timestamp }) =>
      Effect.sync(() => {
        events.push({ kind, attempt, timestamp: timestamp.toString() });
      });
  return {
    paymentStarted: collect("started"),
    paymentCompleted: collect("completed"),
    paymentAbandoned: () => Effect.void,
    paymentFailed: () => Effect.void,
    reservationStarted: () => Effect.void,
    reservationAbandoned: () => Effect.void,
    reservationCompleted: () => Effect.void,
    reservationFulfilled: () => Effect.void,
    availabilityResult: () => Effect.void,
    prePaymentOutcome: () => Effect.void,
  };
};

const runtime = (
  input:
    | typeof SubmitReservationRequest.Type
    | typeof ContinueReservationPaymentRequest.Type,
  events: (typeof PaymentAnalytics.Type)[]
) =>
  checkoutPaymentRuntime({
    release: input.release,
    provider: input.provider,
    analytics: paymentAnalytics(events),
    legalEvidence: (evidence) =>
      makePaymentSubmitLegalEvidence({
        ...evidence,
        termsAndConditions: {
          ...input.documents.termsAndConditions,
          hashAlgorithm: "sha256",
        },
        operatingRules: {
          ...input.documents.operatingRules,
          hashAlgorithm: "sha256",
        },
      }),
  });

export const submitReservationRpc = Effect.fnUntraced(function* (
  input: typeof SubmitReservationRequest.Type
) {
  const { locale } = yield* Caller;
  const analytics: (typeof PaymentAnalytics.Type)[] = [];
  const referral = { value: input.referralCode };
  const checkout = runtime(input, analytics);
  const remembered = RememberedReferral.inMemory(referral).pipe(
    Layer.provide(checkoutDiscountRuntime(input.release)),
    Layer.provide(
      Layer.succeed(ReferralReleaseGate, {
        isOpen: Effect.succeed(input.release.referrals),
        decision: Effect.succeed(input.release.referrals),
      })
    )
  );
  return yield* collectCacheInvalidation(
    Effect.gen(function* () {
      const mode = yield* checkoutPaymentMode(input.provider);
      const { reservationStatusPath } = yield* getCheckoutUrls;
      const result = yield* submitReservation(
        { ...input, locale },
        makePublicReservationPaymentAccount(() => mode === "mock"),
        reservationStatusPath
      ).pipe(
        Effect.catchTag("CheckoutError", (error) =>
          Effect.succeed(
            error.cause instanceof WorkspaceTableUnavailableError
              ? {
                  status: "spot_unavailable" as const,
                  date: error.cause.date,
                  reservation: error.cause.reservation,
                }
              : {
                  status: "rejected" as const,
                  reason: error.code,
                }
          )
        )
      );
      if (result.status === "pricing_changed") {
        const freshSummary = yield* Schema.encodeEffect(checkoutSummarySchema)(
          result.freshSummary
        ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.JsonObject)));
        const changedKeys = yield* Schema.encodeEffect(
          checkoutSummaryChangedKeysSchema
        )(result.changedKeys);
        return {
          checkout: { ...result, freshSummary, changedKeys },
          analytics,
          forgetReferral: false,
        };
      }
      return {
        checkout: result,
        analytics,
        forgetReferral:
          input.referralCode !== undefined && referral.value === undefined,
      };
    }).pipe(
      Effect.provide(remembered.pipe(Layer.provideMerge(checkout))),
      Effect.mapError(() => new PayStateRejected())
    )
  );
});

export const continueReservationPaymentRpc = Effect.fnUntraced(function* (
  input: typeof ContinueReservationPaymentRequest.Type
) {
  const { locale } = yield* Caller;
  const analytics: (typeof PaymentAnalytics.Type)[] = [];
  const reservationId = workspaceReservationIdSchema.make(input.orderId);
  return yield* collectCacheInvalidation(
    Effect.gen(function* () {
      const mode = yield* checkoutPaymentMode(input.provider);
      const payment = yield* readAuthorPaymentWindow(
        reservationId,
        makePublicReservationPaymentAccount(() => mode === "mock")
      );
      if (!payment)
        return { checkout: { status: "unavailable" as const }, analytics };
      const checkout = yield* CheckoutService;
      const result = yield* checkout.resumeReservationPayment(
        {
          reservationId,
          method: input.method,
          fio: { accountKey: payment.window.accountKey },
        },
        locale
      );
      if (result.status === "redirect") {
        return {
          checkout: { status: result.status, redirectUrl: result.redirectUrl },
          analytics,
        };
      }
      if (result.status === "qr_pending")
        return { checkout: { status: result.status }, analytics };
      return { checkout: { status: "unavailable" as const }, analytics };
    }).pipe(
      Effect.provide(runtime(input, analytics)),
      Effect.mapError(() => new PayStateRejected())
    )
  );
});
