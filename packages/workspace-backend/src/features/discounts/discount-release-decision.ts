import type { PostHogFeatureFlagKey } from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import { Effect } from "effect";
import {
  closeUnavailableRelease,
  releaseFromValue,
} from "../feature-flags/backend/release-gate";
import { WorkspaceFeatureFlagService } from "../feature-flags/backend/workspace-feature-flag.service";
import type { DiscountReleaseGates } from "./discount-release-gate.service";

const discountFlags = [
  "calendar_sales",
  "customer_discounts",
  "discount_codes",
] as const satisfies ReadonlyArray<PostHogFeatureFlagKey>;

const discountReleaseGatesClosed: DiscountReleaseGates = {
  calendarSales: false,
  customerDiscounts: false,
  discountCodes: false,
};

/**
 * The discount release gates, decided from their feature flags. A flag
 * PostHog omitted closes its gate; an evaluation that fails closes them all.
 */
export const decideDiscountReleaseGates = WorkspaceFeatureFlagService.pipe(
  Effect.flatMap((featureFlags) =>
    featureFlags.evaluateFlags({ flagKeys: discountFlags })
  ),
  Effect.flatMap((snapshot) =>
    Effect.all({
      calendarSales: releaseFromValue(
        "calendar_sales",
        snapshot.getFlag("calendar_sales")
      ),
      customerDiscounts: releaseFromValue(
        "customer_discounts",
        snapshot.getFlag("customer_discounts")
      ),
      discountCodes: releaseFromValue(
        "discount_codes",
        snapshot.getFlag("discount_codes")
      ),
    })
  ),
  closeUnavailableRelease(discountFlags, discountReleaseGatesClosed)
);
