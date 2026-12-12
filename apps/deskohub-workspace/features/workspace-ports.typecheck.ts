import type {
  InteractiveHandler,
  SurfaceBindings,
} from "@deskohub/workspace-ports";
import type { subscriptions } from "./account/subscriptions.server";
import type { dashboard } from "./administration/overview";
import type { PricingPage } from "./pricing";
import type { bookingDiscovery } from "./reservation/discovery";

/** Next composes client controls and server actions in separate module graphs. */
export type WebsitePorts = SurfaceBindings<
  InteractiveHandler,
  {
    public: {
      discovery: typeof bookingDiscovery & { offerings: typeof PricingPage };
    };
    customer: { subscriptions: typeof subscriptions };
    administration: { dashboard: typeof dashboard };
  }
>;
