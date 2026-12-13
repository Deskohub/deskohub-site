import type {
  InteractiveHandler,
  SurfaceBindings,
} from "@deskohub/workspace-ports";
import type { AccountBindings } from "./account/account-ports";
import type { dashboard } from "./account/administration-link";
import type { resourceLinks } from "./account/workspace-resources";
import type { bookingDiscovery } from "./booking/data/booking-queries";
import type { BookingBindings } from "./booking-ports";
import type { AppPassBindings } from "./pass-ports";
import type { UnlimitedSubscriptionBindings } from "./passes/unlimited-subscription-adapter";
import type { StaffBindings } from "./staff-ports";

/** Native and PWA share the same Expo screens and bindings. */
export type AppPorts = SurfaceBindings<
  InteractiveHandler,
  {
    public: {
      resources: typeof resourceLinks;
      discovery: typeof bookingDiscovery;
    };
    customer: AccountBindings &
      BookingBindings & {
        passes: AppPassBindings;
        subscriptions: UnlimitedSubscriptionBindings;
      };
    administration: StaffBindings & { dashboard: typeof dashboard };
  }
>;
