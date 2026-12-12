import type {
  InteractiveHandler,
  SurfaceBindings,
} from "@deskohub/workspace-ports";
import type { dashboard } from "./account/administration-link";
import type { bookingDiscovery } from "./booking/data/booking-queries";
import type { UnlimitedSubscriptionBindings } from "./passes/unlimited-subscription-adapter";

/** Native and PWA share the same Expo screens and bindings. */
export type AppPorts = SurfaceBindings<
  InteractiveHandler,
  {
    public: { discovery: typeof bookingDiscovery };
    customer: { subscriptions: UnlimitedSubscriptionBindings };
    administration: { dashboard: typeof dashboard };
  }
>;
