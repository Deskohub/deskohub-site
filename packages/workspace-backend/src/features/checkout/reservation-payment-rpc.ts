import {
  checkoutSummaryChangedKeysSchema,
  checkoutSummarySchema,
} from "@deskohub/workspace-domain/features/checkout/checkout-summary";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  Caller,
  type ContinueReservationPaymentRequest,
  type PaymentAnalytics,
  type SubmitReservationRequest,
  type WebhookPaymentAnalytics,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Schema } from "effect";
import { logUnavailableFailure } from "../../shared/answer-unavailable";
import { publishPaymentPublications } from "../../shared/backend/queue/collected-queue-publisher";
import type { QueuePublication } from "../../shared/backend/queue/queue-publisher";
import { collectCacheInvalidation } from "../../shared/cache-invalidation";
import { decideReleaseForCaller } from "../account/auth/caller-release";
import { ReferralReleaseGate } from "../referrals/referral-release-gate";
import { RememberedReferral } from "../referrals/remembered-referral.service";
import { WorkspaceTableUnavailableError } from "../reservation/backend/workspace-availability.service";
import { sendPaymentAnalytics } from "./backend/analytics/captured-payment-analytics";
import type { ICheckoutAnalytics } from "./backend/analytics/checkout-analytics.service";
import { CheckoutService } from "./backend/checkout/checkout.service";
import type { CheckoutError } from "./backend/checkout/checkout-error";
import {
  makePublicReservationPaymentAccount,
  readAuthorPaymentWindow,
} from "./backend/checkout/public-reservation-payment-window";
import { QrPaymentsReleaseGate } from "./backend/checkout/qr-payments-release-gate";
import { submitReservation } from "./backend/checkout/submit-reservation";
import { checkoutDiscountRuntime } from "./checkout-discount-runtime";
import {
  checkoutPaymentMode,
  checkoutPaymentRuntime,
  getCheckoutUrls,
} from "./checkout-payment-runtime";
import {
  isCheckoutRefusal,
  logCheckoutRefusal,
  orPayStateRejected,
} from "./checkout-refusal";
import {
  decidePaymentRelease,
  type PaymentRelease,
} from "./checkout-release-decision";

/** Records payment analytics in `events`, for `sendPaymentAnalytics`. */
export const paymentAnalytics = (
  events: (typeof WebhookPaymentAnalytics.Type)[]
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
    paymentFailed: ({ attempt, timestamp, failureReason }) =>
      Effect.sync(() => {
        events.push({
          kind: "failed",
          attempt,
          timestamp: timestamp.toString(),
          failureReason,
        });
      }),
    reservationStarted: () => Effect.void,
    reservationAbandoned: () => Effect.void,
    reservationCompleted: () => Effect.void,
    reservationFulfilled: () => Effect.void,
    availabilityResult: () => Effect.void,
    prePaymentOutcome: () => Effect.void,
  };
};

/** The Pay page shows a refused checkout's code, never what failed. */
const logRejectedCheckout = (error: CheckoutError) => {
  if (!isCheckoutRefusal(error)) {
    return logUnavailableFailure("rejected", error);
  }
  return error.code === "checkout_failed"
    ? logCheckoutRefusal(error)
    : Effect.void;
};

const runtime = (
  input:
    | typeof SubmitReservationRequest.Type
    | typeof ContinueReservationPaymentRequest.Type,
  release: PaymentRelease,
  events: (typeof PaymentAnalytics.Type)[],
  publications: QueuePublication[]
) =>
  Layer.merge(
    checkoutPaymentRuntime({
      release,
      provider: input.provider,
      analytics: paymentAnalytics(events),
      publications,
    }),
    QrPaymentsReleaseGate.fromDecision(release.qrPayments)
  );

export const submitReservationRpc = Effect.fnUntraced(function* (
  input: typeof SubmitReservationRequest.Type
) {
  const { locale } = yield* Caller;
  const analytics: (typeof PaymentAnalytics.Type)[] = [];
  const publications: QueuePublication[] = [];
  const referral = { value: input.referralCode };
  const release = yield* decideReleaseForCaller(decidePaymentRelease);
  const checkout = runtime(input, release, analytics, publications);
  const remembered = RememberedReferral.inMemory(referral).pipe(
    Layer.provide(checkoutDiscountRuntime(release)),
    Layer.provide(ReferralReleaseGate.fromDecision(release.referrals))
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
          Effect.as(
            logRejectedCheckout(error),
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
          analytics: [],
          forgetReferral: false,
        };
      }
      return {
        checkout: result,
        analytics: [],
        forgetReferral:
          input.referralCode !== undefined && referral.value === undefined,
      };
    }).pipe(
      Effect.provide(remembered.pipe(Layer.provideMerge(checkout))),
      Effect.tap(() => publishPaymentPublications(publications)),
      orPayStateRejected,
      sendPaymentAnalytics(analytics)
    )
  );
});

export const continueReservationPaymentRpc = Effect.fnUntraced(function* (
  input: typeof ContinueReservationPaymentRequest.Type
) {
  const { locale } = yield* Caller;
  const analytics: (typeof PaymentAnalytics.Type)[] = [];
  const publications: QueuePublication[] = [];
  const reservationId = workspaceReservationIdSchema.make(input.orderId);
  const release = yield* decideReleaseForCaller(decidePaymentRelease);
  const respond = <Checkout>(checkout: Checkout) =>
    Effect.succeed({ checkout, analytics: [] });
  return yield* collectCacheInvalidation(
    Effect.gen(function* () {
      const mode = yield* checkoutPaymentMode(input.provider);
      const payment = yield* readAuthorPaymentWindow(
        reservationId,
        makePublicReservationPaymentAccount(() => mode === "mock")
      );
      if (!payment) return yield* respond({ status: "unavailable" as const });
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
        return yield* respond({
          status: result.status,
          redirectUrl: result.redirectUrl,
        });
      }
      if (result.status === "qr_pending")
        return yield* respond({ status: result.status });
      return yield* respond({ status: "unavailable" as const });
    }).pipe(
      Effect.provide(runtime(input, release, analytics, publications)),
      Effect.tap(() => publishPaymentPublications(publications)),
      orPayStateRejected,
      sendPaymentAnalytics(analytics)
    )
  );
});
