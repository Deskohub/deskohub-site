import { ReservationInvoicePdfService as InvoicePdfService } from "@deskohub/workspace-backend/features/accounting/backend/reservation-invoice-pdf.service";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Layer } from "effect";
import { ReservationAuthorizationService } from "@/features/reservation/backend/reservation-authorization.service";
import { AccountingStorage } from "./accounting-storage";

export {
  ReservationInvoiceNotFoundError,
  ReservationInvoiceNotIssuedError,
} from "@deskohub/workspace-backend/features/accounting/backend/reservation-invoice-pdf.service";

/** The backend's reservation invoice PDFs with the app's authorization. */
export class ReservationInvoicePdfService extends InvoicePdfService {
  /**
   * The service deciding who may see an invoice through `authorization`,
   * such as one reading the customer API's session.
   */
  static withAuthorization = <E, R>(
    authorization: Layer.Layer<ReservationAuthorizationService, E, R>
  ) =>
    this.Default.pipe(
      Layer.provide(
        Layer.mergeAll(
          authorization,
          AccountingStorage.Live,
          WorkspaceReservationRepository.Live
        )
      )
    );

  static Live = this.withAuthorization(ReservationAuthorizationService.Live);
}
