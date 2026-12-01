import { ReservationInvoiceService as InvoiceService } from "@deskohub/workspace-backend/features/accounting/backend/reservation-invoice.service";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Layer } from "effect";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { AccountingStorage } from "./accounting-storage";
import { InvoiceEmailDeliveryService } from "./invoice-email-delivery.service";

export type {
  IReservationInvoiceService,
  PostOrderInvoiceState,
} from "@deskohub/workspace-backend/features/accounting/backend/reservation-invoice.service";

export class ReservationInvoiceService extends InvoiceService {
  static Live = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        AccountingStorage.Live,
        WorkspaceDotyposLayer,
        WorkspaceReservationRepository.Live,
        InvoiceEmailDeliveryService.Live
      )
    ),
    Layer.orDie
  );
}
