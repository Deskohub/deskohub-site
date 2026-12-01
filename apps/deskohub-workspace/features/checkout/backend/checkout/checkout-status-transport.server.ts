import "server-only";

import { checkoutStatusSnapshotSchema } from "@deskohub/workspace-domain/features/checkout/checkout-status-snapshot";
import { Effect, Schema } from "effect";
import { capturePaymentAnalytics } from "@deskohub/workspace-backend/features/checkout/backend/analytics/captured-payment-analytics";
import {
  configuredPaymentProvider,
  isMockPaymentEnabled,
} from "@/features/checkout/backend/payment/payment-provider-selection";
import { SeatingMapReleaseGate } from "@/features/reservation/backend/seating-map-release-gate";
import { ReviewSandbox } from "@/features/review-accounts";
import { expireCacheTag } from "@/shared/backend/cache-invalidation";
import { replayQueuePublications } from "@/shared/backend/queue/replay-queue-publications";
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
 * The backend authorizes the caller and refreshes the order; Vercel then
 * publishes the queue messages the refresh produced, expires the cache tags
 * it invalidated, records its payment analytics, and adds the reservation
 * links. A review account's sandbox order, which the backend has no row for,
 * is read here.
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
  const { result, invalidated } = yield* withWorkspaceRpcClient(
    RequestCaller.protectedReservation(requestHeaders, locale),
    preview,
    (client) =>
      client.refreshReservationStatus({
        orderId,
        returnOutcome,
        ...(includeSupportContact !== undefined && { includeSupportContact }),
        provider: isMockPaymentEnabled() ? configuredPaymentProvider() : "nexi",
        release: { seatingMap },
      }),
    "protected-reservation"
  );
  yield* replayQueuePublications(result.publications);
  yield* Effect.forEach(invalidated, expireCacheTag, { discard: true });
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
