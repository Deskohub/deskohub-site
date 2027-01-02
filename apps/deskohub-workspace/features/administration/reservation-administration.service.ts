import { WorkspaceDatabase } from "@deskohub/workspace-backend/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@deskohub/workspace-backend/db/postgres-advisory-lock";
import { AccountingDocumentSnapshots } from "@deskohub/workspace-backend/features/accounting/accounting-document-snapshots";
import { AccountingSnapshotKeyService } from "@deskohub/workspace-backend/features/accounting/accounting-snapshot-key.service";
import { ReservationAdministrationService as AdministrationService } from "@deskohub/workspace-backend/features/administration/reservation-administration.service";
import { WorkspaceCheckoutNetworkDetailsService } from "@deskohub/workspace-backend/features/checkout/backend/fulfillment/network-details.service";
import { PaidFulfillmentQueueService } from "@deskohub/workspace-backend/features/checkout/backend/fulfillment/paid-fulfillment-queue-publication";
import { WorkspaceReservationEmailService } from "@deskohub/workspace-backend/features/checkout/backend/fulfillment/workspace-reservation-email.service";
import { WorkspaceTableAssignmentService } from "@deskohub/workspace-backend/features/checkout/backend/reservation/workspace-table-assignment.service";
import { WorkspaceFeatureFlagService } from "@deskohub/workspace-backend/features/feature-flags/backend/workspace-feature-flag.service";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Layer } from "effect";
import { CustomerEmailLocaleService } from "@/features/account";
import { InvoiceCancellationService } from "@/features/accounting/backend/invoice-cancellation.service";
import { ReservationInvoiceService } from "@/features/accounting/backend/reservation-invoice.service";
import { paymentRefundServiceLive } from "@/features/checkout/backend/payment/payment-refund.service";
import { ReservationAccessService } from "@/features/reservation-access";
import { ReservationInvitations } from "@/features/reservation-invitees/backend/reservation-invitations.service";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { WorkspaceEmailLayer } from "@/shared/backend/config/email.config";

export {
  ReservationAdministrationError,
  type ReservationAdministrationRestorationResult,
  type ReservationCancellationInput,
} from "@deskohub/workspace-backend/features/administration/reservation-administration.service";

/** The backend's reservation administration over the app's integrations. */
export class ReservationAdministrationService extends AdministrationService {
  static override Live = this.perOperationOver(
    Layer.mergeAll(
      WorkspaceDatabaseAdvisoryLock.Default,
      WorkspaceReservationEmailService.Default.pipe(
        Layer.provide(
          Layer.provideMerge(
            ReservationInvitations.Live,
            Layer.provideMerge(
              Layer.provideMerge(
                WorkspaceEmailLayer,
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
      InvoiceCancellationService.Live,
      PaidFulfillmentQueueService.Default,
      ReservationInvoiceService.Live,
      paymentRefundServiceLive,
      AccountingDocumentSnapshots.Default.pipe(
        Layer.provide(AccountingSnapshotKeyService.Default)
      ),
      ReservationAccessService.Live,
      WorkspaceTableAssignmentService.WithoutPassDayMoves.pipe(
        Layer.provide(WorkspaceReservationRepository.Default),
        Layer.provide(WorkspaceDotyposLayer)
      )
    ).pipe(Layer.provideMerge(WorkspaceDatabase.Default))
  );
}
