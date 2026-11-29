import { CustomerDiscountProvider as Provider } from "@deskohub/workspace-backend/features/discounts/customer-discount-provider.service";
import { m } from "@/features/i18n";

export class CustomerDiscountProvider extends Provider {
  static Default = Provider.withLabels((locale) =>
    m.checkoutSummaryItemCustomerDiscount({}, { locale })
  );
}
