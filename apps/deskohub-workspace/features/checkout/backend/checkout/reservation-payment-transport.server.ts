import "server-only";

import {
  checkoutSummaryChangedKeysSchema,
  checkoutSummarySchema,
} from "@deskohub/workspace-domain/features/checkout/checkout-summary";
import { getLegalDocumentPath } from "@deskohub/workspace-domain/features/legal/legal-document-path";
import { Effect, Layer, Schema } from "effect";
import { updateTag } from "next/cache";
import { capturePaymentAnalytics } from "@/features/checkout/backend/analytics/captured-payment-analytics.server";
import { CheckoutError } from "@/features/checkout/backend/checkout/checkout-error";
import {
  configuredPaymentProvider,
  isMockPaymentEnabled,
} from "@/features/checkout/backend/payment/payment-provider-selection";
import type { Locale } from "@/features/i18n";
import { getLegalDocumentVersion } from "@/features/legal/document-version";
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
