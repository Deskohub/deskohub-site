import "server-only";

import { checkoutStatusSnapshotSchema } from "@deskohub/workspace-domain/features/checkout/checkout-status-snapshot";
import { Effect, Schema } from "effect";
import { capturePaymentAnalytics } from "@/features/checkout/backend/analytics/captured-payment-analytics.server";
import { checkoutPaymentProviderMode } from "@/features/checkout/backend/payment/payment-provider-selection";
import { SeatingMapReleaseGate } from "@/features/reservation/backend/seating-map-release-gate";
import { ReviewSandbox } from "@/features/review-accounts";
import { revalidateInvalidatedTagsAfterResponse } from "@/shared/backend/cache-invalidation";
import { withWorkspaceRequestContext } from "@/shared/backend/workspace-request-context";
import type { checkoutBackend } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";
import { withReviewSandboxStatus } from "./checkout-status.service";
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
  const seatingMap = yield* SeatingMapReleaseGate.isOpen.pipe(
    Effect.provide(SeatingMapReleaseGate.Live)
  );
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
        release: { seatingMap },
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
  return yield* Effect.flatMap(ReviewSandbox, (reviewSandbox) =>
    withReviewSandboxStatus(reviewSandbox, { orderId, returnOutcome }, status)
  ).pipe(Effect.provide(ReviewSandbox.Live));
});
