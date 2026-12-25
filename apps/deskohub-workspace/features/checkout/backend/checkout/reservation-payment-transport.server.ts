import "server-only";

import type { AcceptedPaymentDocuments } from "@deskohub/workspace-backend/features/checkout/backend/checkout/payment-submit-documents";
import { PaymentProviderError } from "@deskohub/workspace-backend/features/checkout/backend/payment/payment-provider";
import {
  checkoutSummaryChangedKeysSchema,
  checkoutSummarySchema,
} from "@deskohub/workspace-domain/features/checkout/checkout-summary";
import { Effect, Layer, Schema } from "effect";
import { updateTag } from "next/cache";
import { capturePaymentAnalytics } from "@/features/checkout/backend/analytics/captured-payment-analytics.server";
import { CheckoutError } from "@/features/checkout/backend/checkout/checkout-error";
import { QrPaymentsReleaseGate } from "@/features/checkout/backend/checkout/public-reservation-payment-account";
import { checkoutPaymentProviderMode } from "@/features/checkout/backend/payment/payment-provider-selection";
import type { Locale } from "@/features/i18n";
import { readPublishedPaymentDocuments } from "@/features/legal/published-payment-documents.server";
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

const paymentInput = Effect.fnUntraced(function* (
  documents: AcceptedPaymentDocuments
) {
  const [release, qrPayments] = yield* Effect.all([
    paymentRelease,
    QrPaymentsReleaseGate.isOpen,
  ]);
  return {
    provider: yield* checkoutPaymentProviderMode,
    release: { ...release, qrPayments },
    documents: {
      termsAndConditions: documents.termsAndConditions,
      operatingRules: documents.operatingRules,
    },
  };
});

export const submitReservationRemotely = Effect.fnUntraced(function* (
  {
    locale,
    acceptedDocuments: _acceptedDocuments,
    ...input
  }: SubmitReservationInput,
  documents: AcceptedPaymentDocuments,
  preview: Preview
) {
  const headers = yield* currentRequestHeaders;
  const referralCode = yield* RememberedReferral.browserCode;
  const context = yield* paymentInput(documents);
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
        ...(checkout.paymentPageUnavailable && {
          cause: new PaymentProviderError({
            message: "The payment page could not be opened.",
          }),
        }),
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
  const context = yield* paymentInput(
    yield* readPublishedPaymentDocuments(locale)
  );
  const { result, invalidated } = yield* withWorkspaceRpcClient(
    RequestCaller.protectedReservation(headers, locale),
    preview,
    (client) => client.continueReservationPayment({ ...input, ...context }),
    "protected-reservation",
    checkoutSubmitDeadline
  );
  for (const tag of invalidated) updateTag(tag);
  yield* capturePaymentAnalytics(result.analytics);
  return result.checkout;
});
