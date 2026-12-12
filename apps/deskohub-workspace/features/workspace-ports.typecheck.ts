import type {
  InteractiveHandler,
  SurfaceBindings,
} from "@deskohub/workspace-ports";
import type { loadCustomerAccountUnlimitedPasses } from "./account/account-unlimited-passes.server";
import type { SavedPaymentCards } from "./account/components/billing/saved-payment-cards";
import type { subscriptionActions } from "./account/subscription-actions";
import type { dashboard } from "./administration/overview";
import type { beginUnlimitedCheckout } from "./passes/unlimited-checkout-actions";
import type { PricingPage } from "./pricing";
import type { bookingDiscovery } from "./reservation/discovery";

/** Next composes client controls and server actions in separate module graphs. */
export type WebsitePorts = SurfaceBindings<
  InteractiveHandler,
  {
    public: {
      discovery: typeof bookingDiscovery & { offerings: typeof PricingPage };
    };
    customer: {
      savedCards: { manage: typeof SavedPaymentCards };
      subscriptions: typeof subscriptionActions & {
        start: typeof beginUnlimitedCheckout;
        status: typeof loadCustomerAccountUnlimitedPasses;
      };
    };
    administration: { dashboard: typeof dashboard };
  }
>;
