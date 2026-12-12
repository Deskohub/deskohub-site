import {
  type CustomerPassLayerSet,
  CustomerPassLayers as CustomerPassLayersTag,
} from "@deskohub/workspace-backend/features/customer-api/customer-pass-layers";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { CurrentCustomerAccount } from "@/features/account/backend/current-customer-account";
import { CustomerAccountSections } from "@/features/account/backend/customer-account-sections";
import { checkoutSubmitDeadline } from "@/features/checkout/backend/checkout/checkout-submit-deadline";
import { CoworkPassesReleaseGateForRun } from "@/features/passes/backend/cowork-passes-release-gate";
import { CoworkUnlimitedAutoRenewalReleaseGateForRun } from "@/features/passes/backend/cowork-unlimited-auto-renewal-release-gate";
import { customerPassPurchaseLayers } from "@/features/passes/backend/customer-pass-purchase-layers";
import { CustomerPasses } from "@/features/passes/backend/customer-passes.service";
import { SharedAvailabilityInventoryLive } from "@/features/reservation/backend/availability-inventory-cache.server";
import { ReservationAccessService } from "@/features/reservation-access";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { VercelQueuePublisher } from "@/shared/backend/queue/vercel-queue-publisher";

const livePassLayers: CustomerPassLayerSet = {
  purchases: {
    ...customerPassPurchaseLayers,
    payment: customerPassPurchaseLayers.payment.pipe(
      Layer.provide(VercelQueuePublisher)
    ),
    status: customerPassPurchaseLayers.status.pipe(
      Layer.provide(VercelQueuePublisher)
    ),
  },
  currentAccount: CurrentCustomerAccount.ForProvidedAuthentication,
  giftInvitation: CustomerAccountSections.ForProvidedAuthentication,
  passes: CustomerPasses.Default,
  release: CoworkPassesReleaseGateForRun,
  unlimitedAutoRenewalRelease: CoworkUnlimitedAutoRenewalReleaseGateForRun,
  renewalManagement: Layer.unwrap(
    Effect.promise(async () => {
      const [{ WorkspaceEmailLayer }, { WorkspaceServerAnalyticsLayer }] =
        await Promise.all([
          import(
            "@deskohub/workspace-backend/shared/backend/config/email.config"
          ),
          import(
            "@deskohub/workspace-backend/shared/backend/analytics/workspace-server-analytics"
          ),
        ]);
      return Layer.mergeAll(
        WorkspaceDatabase.Default,
        WorkspaceEmailLayer.pipe(Layer.provide(WorkspaceServerAnalyticsLayer)),
        CustomerAccountSections.ForProvidedAuthentication
      );
    })
  ),
  database: WorkspaceDatabase.Default,
  inventory: SharedAvailabilityInventoryLive,
  accessCodes: ReservationAccessService.Live,
  dotypos: WorkspaceDotyposLayer,
  submitDeadline: Effect.succeed(checkoutSubmitDeadline),
};

export type { CustomerPassLayerSet };

/** The pass handlers' Layers, built from the website's own wiring. */
export class CustomerPassLayers extends CustomerPassLayersTag {
  static Live = this.withLayers({});

  static withLayers(layers: Partial<CustomerPassLayerSet>) {
    return Layer.succeed(CustomerPassLayersTag, {
      ...livePassLayers,
      ...layers,
    });
  }
}
