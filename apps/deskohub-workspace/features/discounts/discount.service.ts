import { DiscountService as BackendDiscountService } from "@deskohub/workspace-backend/features/discounts/discount.service";

export type { DisplayedDiscountAffirmationInput } from "@deskohub/workspace-backend/features/discounts/discount.service";

import { shareAcrossRequests } from "@deskohub/workspace-backend/shared/share-across-requests";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { ReferralService } from "@/features/referrals";
import { CalendarResourceConfigLive } from "@/shared/backend/config/calendar-resource.config";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { WorkspaceGoogleCalendarLayer } from "@/shared/backend/config/google-calendar.config";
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

/**
 * Builds the discount providers once per process, shared by every discount
 * service: they hold clients and configuration and read nothing from the
 * request. The release gates, the referral service and the discount service
 * over them are built per run, so each run sees its own request's decisions
 * (`DiscountReleaseGateService`, `ReferralReleaseGate`).
 */
export function makeDiscountServiceLayer<E, R>(input: {
  readonly service: typeof DiscountService.Default;
  readonly releaseGates: Layer.Layer<DiscountReleaseGateService>;
  readonly referrals: Layer.Layer<ReferralService, E, R>;
}) {
  return input.service.pipe(
    Layer.provide(
      Layer.mergeAll(
        processDiscountProviders,
        input.releaseGates,
        input.referrals
      )
    )
  );
}
