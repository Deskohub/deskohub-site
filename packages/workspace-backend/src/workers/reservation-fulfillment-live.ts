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
import { CheckoutAnalyticsLive } from "../features/checkout/backend/analytics/checkout-analytics-live";
import { FulfillmentLedger } from "../features/checkout/backend/fulfillment/fulfillment-ledger.repository";
import { WorkspaceCheckoutNetworkDetailsService } from "../features/checkout/backend/fulfillment/network-details.service";
import { ReservationFulfillment } from "../features/checkout/backend/fulfillment/reservation-fulfillment.service";
import { WorkspaceReservationEmailService } from "../features/checkout/backend/fulfillment/workspace-reservation-email.service";
import { StandaloneFeatureFlagSourcesLayer } from "../features/feature-flags/backend/standalone-feature-flag-sources";
import { SeatingMapReleaseGate } from "../features/reservation/backend/seating-map-release-gate";
import { WorkspaceReservationRepository } from "../features/reservation/backend/workspace-reservation.repository";
import { WorkspaceReservationService } from "../features/reservation/backend/workspace-reservation.service";
import { ReservationAccessRepository } from "../features/reservation-access/backend/reservation-access.repository";
import { ReservationAccessService } from "../features/reservation-access/backend/reservation-access.service";
import { ReservationInvitations } from "../features/reservation-invitees/backend/reservation-invitations.service";
import { ReservationInviteeEmailKeys } from "../features/reservation-invitees/backend/reservation-invitee-email-keys.service";
import { ReservationInvitees } from "../features/reservation-invitees/backend/reservation-invitees.service";
import { WorkspaceServerAnalyticsLayer } from "../shared/backend/analytics/workspace-server-analytics";
import { WorkspaceDotyposLayer } from "../shared/backend/config/dotypos.config";
import { WorkspaceEmailLayer } from "../shared/backend/config/email.config";
import { WorkspaceIgloohomeLayer } from "../shared/backend/config/igloohome.config";
import { SealedStateKeys } from "../shared/sealed-state-keys.service";

const ReservationsLive = WorkspaceReservationRepository.Default.pipe(
  Layer.provide(WorkspaceDatabase.Default)
);

const InvoiceEmailDependencies = Layer.merge(
  AccountingStorage.Live,
  WorkspaceEmailLayer
);

const InvoicesLive = ReservationInvoiceService.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      AccountingStorage.Live,
      WorkspaceDotyposLayer,
      ReservationsLive,
      InvoiceEmailDeliveryService.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            InvoiceEmailDependencies,
            InvoiceEmailDeliveryRepository.Default.pipe(
              Layer.provide(WorkspaceDatabase.Default)
            ),
            invoiceCancellationNoticesLayer.pipe(
              Layer.provide(InvoiceEmailDependencies)
            )
          )
        )
      )
    )
  ),
  Layer.orDie
);

const SeatingMapGateLive = SeatingMapReleaseGate.Live.pipe(
  Layer.provide(StandaloneFeatureFlagSourcesLayer)
);

const AccessRepositoryLive = ReservationAccessRepository.WithSecureRandom.pipe(
  Layer.provide(WorkspaceDatabase.Default)
);

const ReservationAccessLive = ReservationAccessService.Default.pipe(
  Layer.provide(Layer.merge(AccessRepositoryLive, WorkspaceIgloohomeLayer))
);

const AccessCodesLive = WorkspaceCheckoutAccessCodeService.Default.pipe(
  Layer.provide(ReservationAccessLive)
);

const InvitationsLive = ReservationInvitations.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      ReservationInvitees.Live.pipe(
        Layer.provide(ReservationInviteeEmailKeys.Live),
        Layer.provide(SealedStateKeys.Default),
        Layer.provide(WorkspaceDatabase.Default)
      ),
      ReservationsLive
    )
  )
);

/**
 * Paid reservation fulfillment for the Cloud Run services: the deployment's
 * database, Dotypos, email, Igloohome and PostHog analytics, with release
 * gates read through the standalone flag sources. Each config is read when a
 * run builds the layer, so provide it inside the run, never at startup.
 */
export const WorkerReservationFulfillmentLive =
  ReservationFulfillment.Default.pipe(
    Layer.provide(
      Layer.provideMerge(
        WorkspaceReservationEmailService.Default,
        Layer.provideMerge(
          InvitationsLive,
          Layer.mergeAll(
            WorkspaceEmailLayer,
            WorkspaceCheckoutNetworkDetailsService.Default,
            CustomerEmailLocaleService.Live
          )
        )
      )
    ),
    Layer.provide(CheckoutAnalyticsLive),
    Layer.provide(InvoicesLive),
    Layer.provide(
      WorkspaceReservationService.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            ReservationsLive,
            WorkspaceDatabase.Default,
            WorkspaceDotyposLayer,
            SeatingMapGateLive
          )
        )
      )
    ),
    Layer.provide(AccessCodesLive),
    Layer.provide(ReservationsLive),
    Layer.provide(FulfillmentLedger.Live),
    Layer.provide(ReservationAuthorDirectory.Live),
    Layer.provide(WorkspaceDotyposLayer),
    Layer.provide(WorkspaceServerAnalyticsLayer)
  );

/**
 * Runs one paid reservation fulfillment in this process, building
 * `WorkerReservationFulfillmentLive` for the run.
 */
export const runReservationFulfillment = (orderId: WorkspaceReservationId) =>
  Effect.flatMap(ReservationFulfillment, (fulfillment) =>
    fulfillment.run(orderId)
  ).pipe(Effect.provide(WorkerReservationFulfillmentLive));
