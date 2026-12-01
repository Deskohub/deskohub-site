import {
  DiscountReleaseGateService as BackendDiscountReleaseGateService,
  type DiscountReleaseGates,
  gatesFromDecision,
} from "@deskohub/workspace-backend/features/discounts/discount-release-gate.service";

export type { DiscountReleaseGates } from "@deskohub/workspace-backend/features/discounts/discount-release-gate.service";

import { cached } from "@deskohub/workspace-backend/shared/cached";
import type { PostHogFeatureFlagKey } from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import { Effect, Layer } from "effect";
import {
  closeUnavailableRelease,
  releaseFromValue,
} from "@/features/feature-flags/backend/release-gate";
import { WorkspaceFeatureFlagService } from "@/features/feature-flags/backend/workspace-feature-flag.service";
import { shareWithinRequest } from "@/shared/backend/share-within-request";

const discountFlags = [
  "calendar_sales",
  "customer_discounts",
  "discount_codes",
] as const satisfies ReadonlyArray<PostHogFeatureFlagKey>;

const discountReleaseGatesDisabled: DiscountReleaseGates = {
  calendarSales: false,
  customerDiscounts: false,
  discountCodes: false,
};

const decideDiscountReleaseGates = WorkspaceFeatureFlagService.pipe(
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
  closeUnavailableRelease(discountFlags, discountReleaseGatesDisabled)
);

// One decision per server render, whichever run or layer asks first.
const requestDiscountReleaseGates = shareWithinRequest(
  decideDiscountReleaseGates
);

export class DiscountReleaseGateService extends BackendDiscountReleaseGateService {
  /**
   * Decides the gates at most once per build of the layer, so one run sees
   * one decision, and shares it with every run and layer of the same server
   * render, so a page and its loaders agree. React `cache` doesn't memoize
   * in a Server Action or route handler, where each build decides once.
   * Never put it in a process-wide runtime layer.
   */
  static Default = Layer.effect(
    this,
    WorkspaceFeatureFlagService.pipe(
      Effect.flatMap((featureFlags) =>
        cached(
          requestDiscountReleaseGates.pipe(
            Effect.provideService(WorkspaceFeatureFlagService, featureFlags)
          )
        )
      ),
      Effect.map(gatesFromDecision)
    )
  );

  static Live = this.Default.pipe(
    Layer.provide(WorkspaceFeatureFlagService.Default)
  );
}
