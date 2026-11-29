export {
  type AdvertisementAffirmation,
  type CustomerQuoteInput,
  type ICheckoutPricingService,
  type PaymentPriceAffirmation,
  type PaymentPriceAffirmationInput,
  type PaymentRepricingInput,
  type PreparedCustomerQuote,
  reviewDisplayedOfficePrice,
} from "@deskohub/workspace-backend/features/checkout/backend/checkout/checkout-pricing.service";

import { CheckoutPricingService as BackendCheckoutPricingService } from "@deskohub/workspace-backend/features/checkout/backend/checkout/checkout-pricing.service";
import { Layer } from "effect";
import { DiscountService } from "@/features/discounts/discount.service";
import type { DiscountReleaseGates } from "@/features/discounts/discount-release-gate.service";

export class CheckoutPricingService extends BackendCheckoutPricingService {
  static Live = this.Default.pipe(Layer.provide(DiscountService.Live));

  static withDiscountReleaseGates = (gates: DiscountReleaseGates) =>
    this.Default.pipe(Layer.provide(DiscountService.withReleaseGates(gates)));
}
