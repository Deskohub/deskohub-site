import { InvoiceEmailDeliveryService as DeliveryService } from "@deskohub/workspace-backend/features/accounting/backend/invoice-email-delivery.service";
import { Layer } from "effect";
import { InvoiceCancellationNotices } from "./invoice-cancellation-notices";
import { InvoiceEmailDeliveryRepository } from "./invoice-email-delivery.repository";
import { invoiceEmailDependencies } from "./invoice-email-dependencies";

export {
  InvoiceEmailDeliveryError,
  type InvoiceEmailDeliveryResult,
} from "@deskohub/workspace-backend/features/accounting/backend/invoice-email-delivery.service";

export class InvoiceEmailDeliveryService extends DeliveryService {
  static Live = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        invoiceEmailDependencies(),
        InvoiceEmailDeliveryRepository.Live,
        InvoiceCancellationNotices.Live
      )
    )
  );
}
