import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "../db/database.service";
import { CustomerEmailLocaleService } from "../features/account/backend/customer-email-locale.service";
import { ReservationAuthorDirectory } from "../features/account/backend/reservation-author-directory.service";
import { AccountingStorage } from "../features/accounting/accounting-storage";
import { invoiceCancellationNoticesLayer } from "../features/accounting/backend/invoice-cancellation-notice-delivery";
import { InvoiceEmailDeliveryService } from "../features/accounting/backend/invoice-email-delivery.service";
import { ReservationInvoiceService } from "../features/accounting/backend/reservation-invoice.service";
import { InvoiceEmailDeliveryRepository } from "../features/accounting/invoice-email-delivery.repository";
import { WorkspaceCheckoutAccessCodeService } from "../features/checkout/backend/access-code.service";
import { CheckoutAnalyticsDefault } from "../features/checkout/backend/analytics/checkout-analytics-live";
import { ReservationAnalyticsPerson } from "../features/checkout/backend/analytics/reservation-analytics-person";
import { FulfillmentLedger } from "../features/checkout/backend/fulfillment/fulfillment-ledger.repository";
import { WorkspaceCheckoutNetworkDetailsService } from "../features/checkout/backend/fulfillment/network-details.service";
import { ReservationFulfillment } from "../features/checkout/backend/fulfillment/reservation-fulfillment.service";
import { WorkspaceReservationEmailService } from "../features/checkout/backend/fulfillment/workspace-reservation-email.service";
import { StandaloneFeatureFlagSourcesLayer } from "../features/feature-flags/backend/standalone-feature-flag-sources";
import { AnalyticsConsentLedger } from "../features/legal/backend/analytics-consent-ledger";
import { SeatingMapReleaseGate } from "../features/reservation/backend/seating-map-release-gate";
import { WorkspaceReservationRepository } from "../features/reservation/backend/workspace-reservation.repository";
import { WorkspaceReservationService } from "../features/reservation/backend/workspace-reservation.service";
import { ReservationAccessRepository } from "../features/reservation-access/backend/reservation-access.repository";
import { ReservationAccessService } from "../features/reservation-access/backend/reservation-access.service";
import { ReservationInvitations } from "../features/reservation-invitees/backend/reservation-invitations.service";
import { WorkspaceServerAnalyticsLayer } from "../shared/backend/analytics/workspace-server-analytics";
import { WorkspaceDotyposLayer } from "../shared/backend/config/dotypos.config";
import { WorkspaceEmailOverDatabase } from "../shared/backend/config/email.config";
import { WorkspaceIgloohomeLayer } from "../shared/backend/config/igloohome.config";

const fulfillmentOverHostServices = ReservationFulfillment.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      WorkspaceReservationEmailService.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            ReservationInvitations.LiveOverDatabase,
            WorkspaceCheckoutNetworkDetailsService.Default,
            CustomerEmailLocaleService.Default
          )
        )
      ),
      CheckoutAnalyticsDefault.pipe(
        Layer.provide(
          ReservationAnalyticsPerson.Default.pipe(
            Layer.provide(
              Layer.mergeAll(
                WorkspaceReservationRepository.Default,
                AnalyticsConsentLedger.Default
              )
            )
          )
        )
      ),
      ReservationInvoiceService.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            AccountingStorage.LiveOverDatabase,
            WorkspaceReservationRepository.Default,
            InvoiceEmailDeliveryService.Default.pipe(
              Layer.provide(
                Layer.mergeAll(
                  AccountingStorage.LiveOverDatabase,
                  InvoiceEmailDeliveryRepository.Default,
                  invoiceCancellationNoticesLayer.pipe(
                    Layer.provide(AccountingStorage.LiveOverDatabase)
                  )
                )
              )
            )
          )
        )
      ),
      WorkspaceReservationService.Default.pipe(
        Layer.provide(WorkspaceReservationRepository.Default)
      ),
      WorkspaceCheckoutAccessCodeService.Default.pipe(
        Layer.provide(
          ReservationAccessService.Default.pipe(
            Layer.provide(ReservationAccessRepository.WithSecureRandom)
          )
        )
      ),
      WorkspaceReservationRepository.Default,
      FulfillmentLedger.Default,
      CustomerEmailLocaleService.Default,
      ReservationAuthorDirectory.Default
    )
  )
);

// A worker can host several previews in one process. Build the internal
// repositories anew for each host, even if they share a Layer memo map.
// Keep the host database outside this boundary so its ledger can reuse it.
export const WorkerReservationFulfillmentOverServices = Layer.fresh(
  fulfillmentOverHostServices
);

/**
 * Cloud Run builds the live adapters per run. Both the ledger and the
 * services above use the deployment's own database.
 */
export const WorkerReservationFulfillmentLive =
  WorkerReservationFulfillmentOverServices.pipe(
    Layer.provide(WorkspaceEmailOverDatabase),
    Layer.provide(
      Layer.mergeAll(
        WorkspaceDatabase.Default,
        WorkspaceDotyposLayer,
        WorkspaceIgloohomeLayer,
        WorkspaceServerAnalyticsLayer,
        SeatingMapReleaseGate.Live.pipe(
          Layer.provide(StandaloneFeatureFlagSourcesLayer)
        )
      )
    )
  );

/**
 * Runs one paid reservation fulfillment in this process, building
 * `WorkerReservationFulfillmentLive` for the run.
 */
export const runReservationFulfillment = (orderId: WorkspaceReservationId) =>
  Effect.flatMap(ReservationFulfillment, (fulfillment) =>
    fulfillment.run(orderId)
  ).pipe(Effect.provide(WorkerReservationFulfillmentLive));
