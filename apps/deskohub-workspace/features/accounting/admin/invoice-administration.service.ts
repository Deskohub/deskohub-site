import { WorkspaceDatabase } from "@deskohub/workspace-backend/db/database.service";
import { InvoiceAdministrationService as AdministrationService } from "@deskohub/workspace-backend/features/accounting/admin/invoice-administration.service";
import { Layer } from "effect";
import { ReservationAdministrationService } from "@/features/administration/reservation-administration.service";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { AccountingStorage } from "../backend/accounting-storage";
import { InvoiceArchiveRepository } from "../backend/invoice-archive.repository";
import { InvoiceCancellationService } from "../backend/invoice-cancellation.service";
import { InvoiceEmailDeliveryRepository } from "../backend/invoice-email-delivery.repository";
import { InvoiceEmailDeliveryService } from "../backend/invoice-email-delivery.service";
import { ManualInvoiceCreationRequests } from "./manual-invoice-creation-requests.service";

export {
  getManualInvoiceCreationRequestJson,
  type InvoiceAdministrationCancellation,
  type InvoiceAdministrationCancellationPlan,
  type InvoiceAdministrationCancelResult,
  type InvoiceAdministrationCustomer,
  InvoiceAdministrationCustomerError,
  type InvoiceAdministrationCustomerErrorReason,
  type InvoiceAdministrationDetail,
  InvoiceAdministrationInProgressError,
  type InvoiceAdministrationListItem,
  type InvoiceAdministrationPartialCredit,
  type InvoiceAdministrationTableItem,
  type InvoiceAdministrationUnreadableListItem,
  InvoiceEmailAlreadyAcceptedError,
  sortInvoiceAdministrationItems,
} from "@deskohub/workspace-backend/features/accounting/admin/invoice-administration.service";

/** The backend's invoice administration over the app's integrations. */
export class InvoiceAdministrationService extends AdministrationService {
  static override Live = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        WorkspaceDatabase.Default,
        AccountingStorage.Live,
        InvoiceEmailDeliveryRepository.Live,
        InvoiceArchiveRepository.Live,
        InvoiceCancellationService.Live,
        ReservationAdministrationService.Live,
        ManualInvoiceCreationRequests.Live,
        InvoiceEmailDeliveryService.Live,
        WorkspaceDotyposLayer
      )
    )
  );
}
