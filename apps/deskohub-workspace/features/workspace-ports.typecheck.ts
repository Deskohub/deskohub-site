import type {
  InteractiveHandler,
  SurfaceBindings,
} from "@deskohub/workspace-ports";
import type { AccountBindings } from "./account/account-ports";
import type { loadCustomerAccountUnlimitedPasses } from "./account/account-unlimited-passes.server";
import type { subscriptionActions } from "./account/subscription-actions";
import type { dashboard } from "./administration/overview";
import type { BookingBindings } from "./booking-ports";
import type { WebsitePassBindings } from "./pass-ports";
import type { beginUnlimitedCheckout } from "./passes/unlimited-checkout-actions";
import type { PricingPage } from "./pricing";
import type { bookingDiscovery } from "./reservation/discovery";
import type { StaffBindings } from "./staff-ports";

/** Next composes client controls and server actions in separate module graphs. */
export type WebsitePorts = SurfaceBindings<
  InteractiveHandler,
  {
    public: {
      resources: {
        privacy: typeof import("../app/[locale]/(site)/(full-header)/account/legal/page").default;
        contact: typeof import("../app/[locale]/(site)/(full-header)/contact/page").default;
        gallery: typeof import("../app/[locale]/(site)/(full-header)/gallery/page").default;
        faq: typeof import("../app/[locale]/(site)/(full-header)/faq/page").default;
        android: typeof import("../app/[locale]/(site)/(full-header)/android/page").default;
      };
      discovery: typeof bookingDiscovery & { offerings: typeof PricingPage };
    };
    customer: AccountBindings &
      BookingBindings & {
        passes: WebsitePassBindings;
        subscriptions: typeof subscriptionActions & {
          start: typeof beginUnlimitedCheckout;
          status: typeof loadCustomerAccountUnlimitedPasses;
        };
      };
    administration: StaffBindings & { dashboard: typeof dashboard };
  }
>;
