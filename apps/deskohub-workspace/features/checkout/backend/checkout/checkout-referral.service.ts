import { CheckoutReferralService as BackendCheckoutReferralService } from "@deskohub/workspace-backend/features/checkout/backend/checkout/checkout-referral.service";
import { Layer } from "effect";
import { ReferralService } from "@/features/referrals";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { SealedStateKeys } from "@/shared/backend/sealed-state-keys.service";
import { CheckoutPricingService } from "./checkout-pricing.service";
import { localPayableCheckout } from "./payable-checkout.service";

export type {
  CheckoutReferralResult,
  ICheckoutReferralService,
} from "@deskohub/workspace-backend/features/checkout/backend/checkout/checkout-referral.service";

export class CheckoutReferralService extends BackendCheckoutReferralService {
  static Live = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        ReferralService.Live,
        CheckoutPricingService.Live,
        localPayableCheckout,
        WorkspaceDotyposLayer,
        SealedStateKeys.Default
      )
    )
  );
}
