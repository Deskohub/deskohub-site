import { CustomerInvoiceService as Capability } from "@deskohub/workspace-backend/features/account/backend/customer-invoice.service";
import { Layer } from "effect";
import { AccountingStorage } from "@/features/accounting/backend/accounting-storage";
import { CurrentCustomerAccount } from "./current-customer-account";
import { CustomerAccountLinkRepository } from "./customer-account-link.repository";

export type { CustomerInvoiceListing } from "@deskohub/workspace-backend/features/account/backend/customer-invoice.service";
export {
  CustomerInvoiceNotFoundError,
  CustomerInvoicesLoadError,
  CustomerInvoicesUnavailableError,
} from "@deskohub/workspace-backend/features/account/backend/customer-invoice-records";

export class CustomerInvoiceService extends Capability {
  /**
   * For the account the caller's `CurrentCustomerAccount` reads, such as one
   * built from a customer API request's own authentication.
   */
  static ForCurrentAccount = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(CustomerAccountLinkRepository.Live, AccountingStorage.Live)
    )
  );

  static Live = this.ForCurrentAccount.pipe(
    Layer.provide(CurrentCustomerAccount.Live)
  );
}
