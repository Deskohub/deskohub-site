import { reservationInvoiceServiceLive } from "@deskohub/workspace-backend/features/accounting/admin/invoice-administration.live";
import { ReservationInvoiceService as InvoiceService } from "@deskohub/workspace-backend/features/accounting/backend/reservation-invoice.service";

export type {
  IReservationInvoiceService,
  PostOrderInvoiceState,
} from "@deskohub/workspace-backend/features/accounting/backend/reservation-invoice.service";

export class ReservationInvoiceService extends InvoiceService {
  static Live = reservationInvoiceServiceLive;
}
