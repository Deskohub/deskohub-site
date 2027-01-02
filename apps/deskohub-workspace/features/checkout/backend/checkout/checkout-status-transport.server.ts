import "server-only";

import { checkoutStatusSnapshotSchema } from "@deskohub/workspace-domain/features/checkout/checkout-status-snapshot";
import { Effect, Schema } from "effect";
import { capturePaymentAnalytics } from "@/features/checkout/backend/analytics/captured-payment-analytics.server";
import { checkoutPaymentProviderMode } from "@/features/checkout/backend/payment/payment-provider-selection";
import { ReferralReleaseGateRequest } from "@/features/referrals/referral-release-gate.server";
import { RememberedReferral } from "@/features/referrals/remembered-referral.service";
import { ReviewSandbox } from "@/features/review-accounts";
import { revalidateInvalidatedTagsAfterResponse } from "@/shared/backend/cache-invalidation";
import { withWorkspaceRequestContext } from "@/shared/backend/workspace-request-context";
import type { checkoutBackend } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";
import {
  withBookedSelections,
  withReviewSandboxStatus,
} from "./checkout-status.service";
import type { CheckoutStatusPageInput } from "./checkout-status-page.server";

type Preview = Effect.Success<typeof checkoutBackend>["preview"];

/**
 * The status page's order status read through `Checkout.refreshReservationStatus`.
 * The backend authorizes the caller and refreshes the order; Vercel records
 * its payment analytics, adds the reservation links, and refreshes the cache
 * tags it invalidated after the response. A review account's sandbox order,
 * which the backend has no row for, is read here.
 */
export const loadCheckoutStatusRemotely = Effect.fn(
  "CheckoutStatusPage.loadRemotely"
)(function* (
  {
    requestHeaders,
    locale,
    orderId,
    returnOutcome,
    includeSupportContact,
  }: CheckoutStatusPageInput,
  preview: Preview
) {
  const provider = yield* checkoutPaymentProviderMode;
  const result = yield* withWorkspaceRpcClient(
    RequestCaller.protectedReservation(requestHeaders, locale),
    preview,
    (client) =>
      client.refreshReservationStatus({
        orderId,
        returnOutcome,
        ...(includeSupportContact !== undefined && { includeSupportContact }),
        provider,
      }),
    "protected-reservation"
  ).pipe(revalidateInvalidatedTagsAfterResponse);
  yield* capturePaymentAnalytics(result.analytics).pipe(
    withWorkspaceRequestContext(requestHeaders)
  );
  if (!result.authorized) {
    return { orderId, returnOutcome, status: "not_found" as const };
  }
  const status = yield* Schema.decodeUnknownEffect(
    checkoutStatusSnapshotSchema
  )(result.status);
  if (status.status !== "not_found") return withBookedSelections(status);
  return yield* Effect.flatMap(ReviewSandbox, (reviewSandbox) =>
    withReviewSandboxStatus(reviewSandbox, { orderId, returnOutcome }, status)
  ).pipe(Effect.provide(ReviewSandbox.Live));
});

/** The installed API owns order routing, review accounts and the withdrawal ledger. */
export const loadInstalledCheckoutStatus = Effect.fn(
  "CheckoutStatusPage.loadInstalled"
)(function* (
  {
    requestHeaders,
    locale,
    orderId,
    returnOutcome,
  }: Pick<
    CheckoutStatusPageInput,
    "requestHeaders" | "locale" | "orderId" | "returnOutcome"
  >,
  preview: NonNullable<Preview>
) {
  const provider = yield* checkoutPaymentProviderMode;
  const referralCode = yield* RememberedReferral.browserCode.pipe(
    Effect.provide(ReferralReleaseGateRequest)
  );
  const page = yield* withWorkspaceRpcClient(
    RequestCaller.protectedReservation(requestHeaders, locale),
    preview,
    (client) =>
      client.checkoutStatusPage({
        orderId,
        returnOutcome,
        provider,
        ...(referralCode !== undefined && { referralCode }),
      }),
    "protected-reservation"
  ).pipe(revalidateInvalidatedTagsAfterResponse);
  if (page.kind === "pass-purchase") return page;
  yield* capturePaymentAnalytics(page.analytics).pipe(
    withWorkspaceRequestContext(requestHeaders)
  );
  const snapshot = yield* Schema.decodeUnknownEffect(
    checkoutStatusSnapshotSchema
  )(page.status);
  const status = withBookedSelections(snapshot);
  return {
    kind: page.kind,
    signInRequired: page.signInRequired,
    forgetReferral: page.forgetReferral === true,
    recordedRefund: page.recordedRefund,
    status:
      page.reviewSandbox && status.status !== "not_found"
        ? { ...status, reviewSandbox: true as const }
        : status,
  };
});
