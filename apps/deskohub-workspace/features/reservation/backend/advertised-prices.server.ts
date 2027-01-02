import "server-only";

import type { AdvertisedPriceRequest } from "@deskohub/workspace-domain/features/checkout/advertised-price";
import { priceAdvertisedRequests } from "@deskohub/workspace-domain/features/checkout/advertised-price-batch";
import { Effect, Layer } from "effect";
import { buildAdvertisedPrice } from "@/features/checkout/backend/checkout/advertised-price.server";
import { CheckoutPricingService } from "@/features/checkout/backend/checkout/checkout-pricing.service";
import { OfficeReleaseGateRequest } from "@/features/office/backend/office-release-gate.server";
import { ReferralReleaseGateRequest } from "@/features/referrals/referral-release-gate.server";
import { TeamTableReleaseGate } from "@/features/team-table/backend/team-table-release-gate";
import { SealedStateKeys } from "@/shared/backend/sealed-state-keys.service";
import { currentPreviewFrontendRequest } from "@/shared/rpc/preview-frontend-request-scope.server";
import { readInstalledAdvertisedPrices } from "./advertised-price-transport.server";
import { pagePreload } from "./page-preload";

export const loadAdvertisedPrices = Effect.fn(
  "reservation.loadAdvertisedPrices"
)(function* (requests: ReadonlyArray<AdvertisedPriceRequest>) {
  return yield* priceAdvertisedRequests(requests, (request) =>
    buildAdvertisedPrice(request).pipe(
      Effect.provide(
        Layer.mergeAll(OfficeReleaseGateRequest, TeamTableReleaseGate.Live)
      )
    )
  );
});

/**
 * Prices with live pricing on this website, or on an installed preview only
 * through its paired API, whose keys, releases and sales make the offer.
 */
export const loadLiveAdvertisedPrices = Effect.fnUntraced(function* (
  requests: ReadonlyArray<AdvertisedPriceRequest>
) {
  if (currentPreviewFrontendRequest() !== undefined) {
    return yield* readInstalledAdvertisedPrices(requests);
  }
  return yield* loadAdvertisedPrices(requests).pipe(
    Effect.provide(
      Layer.mergeAll(
        CheckoutPricingService.Live.pipe(
          Layer.provideMerge(ReferralReleaseGateRequest)
        ),
        SealedStateKeys.Default
      )
    ),
    Effect.scoped
  );
});

/**
 * The prices a reservation page renders with, loaded with live pricing and
 * bounded by the page preload deadline. Nothing it fails or runs late on,
 * including starting pricing, fails the page: the client loads what is
 * missing.
 */
export const preloadPageAdvertisedPrices = (
  requests: ReadonlyArray<AdvertisedPriceRequest>
) => loadLiveAdvertisedPrices(requests).pipe(pagePreload("advertised prices"));
