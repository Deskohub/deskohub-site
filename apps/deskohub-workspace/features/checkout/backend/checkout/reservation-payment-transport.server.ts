import "server-only";

import { paymentAttemptIdSchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import {
  checkoutSummaryChangedKeysSchema,
  checkoutSummarySchema,
} from "@deskohub/workspace-domain/features/checkout/checkout-summary";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import type { PaymentAnalytics } from "@deskohub/workspace-rpc";
import { Effect, Layer, Schema } from "effect";
import { updateTag } from "next/cache";
import { CheckoutAnalytics } from "@/features/checkout/backend/analytics";
import { CheckoutError } from "@/features/checkout/backend/checkout/checkout-error";
import {
  configuredPaymentProvider,
  isMockPaymentEnabled,
} from "@/features/checkout/backend/payment/payment-provider-selection";
import type { Locale } from "@/features/i18n";
import { getLegalDocumentVersion } from "@/features/legal/document-version";
import { getLegalDocumentPath } from "@/features/legal/legal-document-path";
import { OfficeReleaseGate } from "@/features/office/backend/office-release-gate";
import { CoworkPassesReleaseGate } from "@/features/passes/backend/cowork-passes-release-gate";
import { clearReferralCodeCookie } from "@/features/referrals/referral-code-cookie";
import { RememberedReferral } from "@/features/referrals/remembered-referral.service";
import { checkoutRelease } from "@/features/reservation/actions/prepare-pay-state-transport.server";
import type { SubmitReservationInput } from "@/features/reservation/actions/submit-reservation-input";
import { checkoutSubmissionError } from "@/features/reservation/actions/submit-workspace-reservation";
import { OvernightStayReleaseGate } from "@/features/reservation/backend/overnight-stay-release-gate";
import { WorkspaceTableUnavailableError } from "@/features/reservation/backend/workspace-availability.service";
import { TeamTableReleaseGate } from "@/features/team-table/backend/team-table-release-gate";
import { replayQueuePublications } from "@/shared/backend/queue/replay-queue-publications";
import { getRequestCookies } from "@/shared/backend/utils/request-cookies";
import { catchRecoverableCause } from "@/shared/backend/workspace-effect";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";
import type { checkoutBackend } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";

import { checkoutSubmitDeadline } from "./checkout-submit-deadline";

type Preview = Effect.Success<typeof checkoutBackend>["preview"];

export const paymentRelease = checkoutRelease(
  "affirm_displayed_discounts"
).pipe(
  Effect.provide(
    Layer.mergeAll(
      CoworkPassesReleaseGate.Live,
      OfficeReleaseGate.Live,
      OvernightStayReleaseGate.Live,
      TeamTableReleaseGate.Live
    )
  )
);

const paymentInput = Effect.fnUntraced(function* (locale: Locale) {
  const release = yield* paymentRelease;
  const document = (key: "terms-and-conditions" | "operating-rules") => ({
    path: getLegalDocumentPath(locale, key),
    hash: getLegalDocumentVersion(locale, key),
  });
  return {
    provider: isMockPaymentEnabled()
      ? configuredPaymentProvider()
      : ("nexi" as const),
    release,
    documents: {
      termsAndConditions: document("terms-and-conditions"),
      operatingRules: document("operating-rules"),
    },
  };
});

/** Records the payment analytics a backend checkout call collected. */
export const capturePaymentAnalytics = Effect.fnUntraced(
  function* (events: readonly (typeof PaymentAnalytics.Type)[]) {
    if (!events.length) return;
    const analytics = yield* CheckoutAnalytics;
    for (const recorded of events) {
      const { attempt, timestamp } = recorded;
      const event = {
        attempt: {
          ...attempt,
          id: paymentAttemptIdSchema.make(attempt.id),
          workspaceReservationId:
            attempt.workspaceReservationId === null
              ? null
              : workspaceReservationIdSchema.make(
                  attempt.workspaceReservationId
                ),
        },
        timestamp: Temporal.Instant.from(timestamp),
      };
      if (recorded.kind === "failed") {
        yield* analytics.paymentFailed({
          ...event,
          failureReason: recorded.failureReason,
        });
      } else if (recorded.kind === "started") {
        yield* analytics.paymentStarted(event);
      } else {
        yield* analytics.paymentCompleted(event);
      }
    }
  },
  (effect) =>
    effect.pipe(
      Effect.provide(CheckoutAnalytics.Live),
      catchRecoverableCause(() =>
        Effect.logWarning("Checkout payment analytics were not captured")
      )
    )
);

export const submitReservationRemotely = Effect.fnUntraced(function* (
  { locale, ...input }: SubmitReservationInput,
  preview: Preview
) {
  const headers = yield* currentRequestHeaders;
  const referralCode = yield* RememberedReferral.browserCode;
  const context = yield* paymentInput(locale);
  const { result, invalidated } = yield* withWorkspaceRpcClient(
    RequestCaller.protectedReservation(headers, locale),
    preview,
    (client) =>
      client.submitReservation({
        ...input,
        ...context,
        ...(referralCode !== undefined && { referralCode }),
      }),
    "protected-reservation",
    checkoutSubmitDeadline
  );
  yield* replayQueuePublications(result.publications);
  for (const tag of invalidated) updateTag(tag);
  yield* capturePaymentAnalytics(result.analytics);
  const checkout = result.checkout;
  if (checkout.status === "spot_unavailable") {
    return yield* checkoutSubmissionError(
      locale,
      new CheckoutError({
        code: "checkout_failed",
        message: "Requested reservation spot is unavailable.",
        cause: new WorkspaceTableUnavailableError({
          date: checkout.date,
          reservation: checkout.reservation,
        }),
      })
    );
  }
  if (checkout.status === "rejected") {
    return yield* checkoutSubmissionError(
      locale,
      new CheckoutError({
        code: checkout.reason,
        message: "Checkout submission rejected.",
      })
    );
  }
  if (result.forgetReferral) {
    const cookies = yield* getRequestCookies;
    clearReferralCodeCookie(
      cookies,
      headers.get("x-forwarded-proto") !== "http"
    );
  }
  const message = "Checkout started successfully";
  if (checkout.status === "pricing_changed") {
    const [freshSummary, changedKeys] = yield* Effect.all([
      Schema.decodeUnknownEffect(checkoutSummarySchema)(checkout.freshSummary),
      Schema.decodeUnknownEffect(checkoutSummaryChangedKeysSchema)(
        checkout.changedKeys
      ),
    ]);
    return { message, ...checkout, freshSummary, changedKeys };
  }
  return { message, ...checkout };
});

export const continueReservationPaymentRemotely = Effect.fnUntraced(function* (
  {
    locale,
    ...input
  }: { locale: Locale; orderId: string; method: "card" | "qr" },
  preview: Preview
) {
  const headers = yield* currentRequestHeaders;
  const context = yield* paymentInput(locale);
  const { result, invalidated } = yield* withWorkspaceRpcClient(
    RequestCaller.protectedReservation(headers, locale),
    preview,
    (client) => client.continueReservationPayment({ ...input, ...context }),
    "protected-reservation",
    checkoutSubmitDeadline
  );
  yield* replayQueuePublications(result.publications);
  for (const tag of invalidated) updateTag(tag);
  yield* capturePaymentAnalytics(result.analytics);
  return result.checkout;
});
