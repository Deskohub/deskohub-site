import { DiscountService as BackendDiscountService } from "@deskohub/workspace-backend/features/discounts/discount.service";

export type { DisplayedDiscountAffirmationInput } from "@deskohub/workspace-backend/features/discounts/discount.service";

import { shareAcrossRequests } from "@deskohub/workspace-backend/shared/share-across-requests";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { ReferralService } from "@/features/referrals";
import { CalendarResourceConfigLive } from "@/shared/backend/config/calendar-resource.config";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { WorkspaceGoogleCalendarLayer } from "@/shared/backend/config/google-calendar.config";
import { currentPreviewFrontendRequest } from "@/shared/rpc/preview-frontend-request-scope.server";
import { CalendarDiscountProvider } from "./calendar-discount-provider.service";
import { CustomerDiscountProvider } from "./customer-discount-provider.service";
import { DiscountDefinitionRepository } from "./discount-definition.repository";
import {
  DiscountReleaseGateService,
  type DiscountReleaseGates,
} from "./discount-release-gate.service";
import {
  readAdvertisedDiscounts,
  readDiscountCodePreview,
  readInstalledAdvertisedDiscounts,
  readInstalledDiscountCodePreview,
} from "./discount-transport.server";
import { PromotionCodeRepository } from "./promotion-code.repository";
import { PromotionCodeProvider } from "./promotion-code-provider.service";

// Shared by every discount service; see `makeDiscountServiceLayer`, below.
const processDiscountProviders = shareAcrossRequests(
  Layer.mergeAll(
    CalendarDiscountProvider.Live,
    CustomerDiscountProvider.Default,
    PromotionCodeProvider.Default
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mergeAll(
          DiscountDefinitionRepository.Default,
          PromotionCodeRepository.Default
        ).pipe(Layer.provide(WorkspaceDatabase.Default)),
        WorkspaceGoogleCalendarLayer,
        CalendarResourceConfigLive,
        WorkspaceDotyposLayer
      )
    )
  )
);

export class DiscountService extends BackendDiscountService {
  static Default = BackendDiscountService.withReadAdapters(
    readAdvertisedDiscounts,
    readDiscountCodePreview
  );

  static Live = makeDiscountServiceLayer({
    service: this.Default,
    releaseGates: DiscountReleaseGateService.Live,
    referrals: ReferralService.Live,
  });

  /**
   * The live discounts under release gates the caller already decided, for
   * work that must not read the request, such as a cached render.
   */
  static withReleaseGates = (gates: DiscountReleaseGates) =>
    makeDiscountServiceLayer({
      service: this.Default,
      releaseGates: DiscountReleaseGateService.fromDecisions(gates),
      referrals: ReferralService.Live,
    });
}

const installedDiscounts = BackendDiscountService.withRemoteReads(
  readInstalledAdvertisedDiscounts,
  readInstalledDiscountCodePreview
);

/**
 * Builds the discount providers once per process, shared by every discount
 * service: they hold clients and configuration and read nothing from the
 * request. The release gates, the referral service and the discount service
 * over them are built per run, so each run sees its own request's decisions
 * (`DiscountReleaseGateService`, `ReferralReleaseGate`).
 *
 * Each build chooses for its own request. An installed preview's request,
 * including one that already ended, gets the discounts of its paired API and
 * builds neither these providers nor the referral service.
 */
export function makeDiscountServiceLayer<E, R>(input: {
  readonly service: typeof DiscountService.Default;
  readonly releaseGates: Layer.Layer<DiscountReleaseGateService>;
  readonly referrals: Layer.Layer<ReferralService, E, R>;
}) {
  const ordinaryDiscounts = input.service.pipe(
    Layer.provide(Layer.merge(processDiscountProviders, input.referrals))
  );
  return Layer.unwrap(
    Effect.sync(() =>
      currentPreviewFrontendRequest() === undefined
        ? ordinaryDiscounts
        : installedDiscounts
    )
  ).pipe(Layer.provide(input.releaseGates));
}
