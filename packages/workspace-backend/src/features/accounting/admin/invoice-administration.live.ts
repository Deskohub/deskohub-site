import { Layer } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "../../../db/postgres-advisory-lock";
import { WorkspaceServerAnalyticsLayer } from "../../../shared/backend/analytics/workspace-server-analytics";
import { WorkspaceDotyposLayer } from "../../../shared/backend/config/dotypos.config";
import { WorkspaceEmailLayer as WorkspaceEmailReportingLayer } from "../../../shared/backend/config/email.config";
import { WorkspaceIgloohomeLayer } from "../../../shared/backend/config/igloohome.config";
import { ConfiguredCloudTasksPublisher } from "../../../shared/backend/queue/configured-cloud-tasks-publisher";
import { SealedStateKeys } from "../../../shared/sealed-state-keys.service";
import { CustomerEmailLocaleService } from "../../account/backend/customer-email-locale.service";
import { ReservationAdministrationService } from "../../administration/reservation-administration.service";
import { WorkspaceCheckoutNetworkDetailsService } from "../../checkout/backend/fulfillment/network-details.service";
import { PaidFulfillmentQueueService } from "../../checkout/backend/fulfillment/paid-fulfillment-queue-publication";
import { WorkspaceReservationEmailService } from "../../checkout/backend/fulfillment/workspace-reservation-email.service";
import { PaymentProvidersLive } from "../../checkout/backend/payment/payment-providers";
import { PaymentRefundService } from "../../checkout/backend/payment/payment-refund.service";
import { PaymentRefundRepository } from "../../checkout/backend/repositories/payment-refund.repository";
import { WorkspaceTableAssignmentService } from "../../checkout/backend/reservation/workspace-table-assignment.service";
import { WorkspaceFeatureFlagService } from "../../feature-flags/backend/workspace-feature-flag.service";
import { WorkspaceReservationRepository } from "../../reservation/backend/workspace-reservation.repository";
import { ReservationAccessRepository } from "../../reservation-access/backend/reservation-access.repository";
import { ReservationAccessService } from "../../reservation-access/backend/reservation-access.service";
import { ReservationInvitations } from "../../reservation-invitees/backend/reservation-invitations.service";
import { ReservationInviteeEmailKeys } from "../../reservation-invitees/backend/reservation-invitee-email-keys.service";
import { ReservationInvitees } from "../../reservation-invitees/backend/reservation-invitees.service";
import { AccountingDocumentSnapshots } from "../accounting-document-snapshots";
import { AccountingSnapshotKeyService } from "../accounting-snapshot-key.service";
import { AccountingStorage } from "../accounting-storage";
import { invoiceCancellationNoticesLayer } from "../backend/invoice-cancellation-notice-delivery";
import { InvoiceEmailDeliveryService } from "../backend/invoice-email-delivery.service";
import { ReservationInvoiceService } from "../backend/reservation-invoice.service";
import { InvoiceArchiveRepository } from "../invoice-archive.repository";
import { InvoiceCancellationService } from "../invoice-cancellation.service";
import { InvoiceEmailDeliveryRepository } from "../invoice-email-delivery.repository";
import { InvoiceAdministrationService } from "./invoice-administration.service";
import { ManualInvoiceCreationRequests } from "./manual-invoice-creation-requests.service";

/*
 * The deployment's live layers, over backend configuration only. Every
 * provider reads its environment when its layer is built, never on import.
 * Layers are shared by reference, so one build of several of them makes one
 * `WorkspaceDatabase` for the email tracker and its callers.
 */

/** The Workspace email service reporting to the server's analytics. */
export const workspaceEmailLive = WorkspaceEmailReportingLayer.pipe(
  Layer.provide(WorkspaceServerAnalyticsLayer)
);

/** Accounting storage and email, which invoice email needs. */
export const invoiceEmailDependenciesLive = Layer.merge(
  AccountingStorage.Live,
  workspaceEmailLive
);

export const invoiceEmailDeliveryRepositoryLive =
  InvoiceEmailDeliveryRepository.Default.pipe(
    Layer.provide(WorkspaceDatabase.Default)
  );

export const invoiceCancellationNoticesLive =
  invoiceCancellationNoticesLayer.pipe(
    Layer.provide(invoiceEmailDependenciesLive)
  );

export const invoiceCancellationServiceLive =
  InvoiceCancellationService.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        WorkspaceDatabase.Default,
        AccountingStorage.Live,
        invoiceEmailDeliveryRepositoryLive,
        invoiceCancellationNoticesLive
      )
    )
  );

export const invoiceEmailDeliveryServiceLive =
  InvoiceEmailDeliveryService.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        invoiceEmailDependenciesLive,
        invoiceEmailDeliveryRepositoryLive,
        invoiceCancellationNoticesLive
      )
    )
  );

export const reservationInvoiceServiceLive =
  ReservationInvoiceService.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        AccountingStorage.Live,
        WorkspaceDotyposLayer,
        WorkspaceReservationRepository.Live,
        invoiceEmailDeliveryServiceLive
      )
    ),
    Layer.orDie
  );

export const paymentRefundServiceLive = PaymentRefundService.Default.pipe(
  Layer.provide(PaymentRefundRepository.Default),
  Layer.provide(WorkspaceDatabase.Default),
  Layer.provide(PaymentProvidersLive)
);

export const reservationAccessServiceLive =
  ReservationAccessService.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        ReservationAccessRepository.WithSecureRandom.pipe(
          Layer.provide(WorkspaceDatabase.Default)
        ),
        WorkspaceIgloohomeLayer
      )
    )
  );

export const reservationInviteesLive = ReservationInvitees.Live.pipe(
  Layer.provide(
    Layer.mergeAll(
      WorkspaceDatabase.Default,
      ReservationInviteeEmailKeys.Live.pipe(
        Layer.provide(SealedStateKeys.Default)
      )
    )
  )
);

export const reservationInvitationsLive = ReservationInvitations.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      reservationInviteesLive,
      WorkspaceReservationRepository.Default.pipe(
        Layer.provide(WorkspaceDatabase.Default)
      )
    )
  )
);

export const reservationAdministrationLive =
  ReservationAdministrationService.perOperationOver(
    Layer.mergeAll(
      WorkspaceDatabaseAdvisoryLock.Default,
      WorkspaceReservationEmailService.Default.pipe(
        Layer.provide(
          Layer.provideMerge(
            reservationInvitationsLive,
            Layer.provideMerge(
              Layer.provideMerge(
                workspaceEmailLive,
                WorkspaceCheckoutNetworkDetailsService.Default
              ),
              CustomerEmailLocaleService.Live
            )
          )
        )
      ),
      WorkspaceReservationRepository.Default,
      WorkspaceDotyposLayer,
      WorkspaceFeatureFlagService.Default,
      invoiceCancellationServiceLive,
      PaidFulfillmentQueueService.Default.pipe(
        Layer.provide(ConfiguredCloudTasksPublisher)
      ),
      reservationInvoiceServiceLive,
      paymentRefundServiceLive,
      AccountingDocumentSnapshots.Default.pipe(
        Layer.provide(AccountingSnapshotKeyService.Default)
      ),
      reservationAccessServiceLive,
      WorkspaceTableAssignmentService.Default.pipe(
        Layer.provide(WorkspaceReservationRepository.Default),
        Layer.provide(WorkspaceDotyposLayer)
      )
    ).pipe(Layer.provideMerge(WorkspaceDatabase.Default))
  );

/** Invoice administration over the deployment's live integrations. */
export const InvoiceAdministrationLive =
  InvoiceAdministrationService.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        WorkspaceDatabase.Default,
        AccountingStorage.Live,
        invoiceEmailDeliveryRepositoryLive,
        InvoiceArchiveRepository.Live,
        invoiceCancellationServiceLive,
        reservationAdministrationLive,
        ManualInvoiceCreationRequests.Live,
        invoiceEmailDeliveryServiceLive,
        WorkspaceDotyposLayer
      )
    )
  );
