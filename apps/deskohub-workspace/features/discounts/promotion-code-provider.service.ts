import { PromotionCodeProvider as Provider } from "@deskohub/workspace-backend/features/discounts/promotion-code-provider.service";
import { getWorkspaceProductKey } from "@/features/checkout/product-identity";
import { m } from "@/features/i18n";

export type {
  PromotionCodePreviewInput,
  PromotionCodeProviderInput,
} from "@deskohub/workspace-backend/features/discounts/promotion-code-provider.service";

export class PromotionCodeProvider extends Provider {
  static Default = Provider.withLabels(
    (locale) => m.checkoutVoucherLabel({}, { locale }),
    getWorkspaceProductKey
  );
}
