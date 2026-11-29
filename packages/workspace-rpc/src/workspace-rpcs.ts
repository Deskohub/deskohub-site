import { CapabilitiesRpcs } from "./capabilities";
import { EdgeGatewayRpcs } from "./edge-gateway";
import { EmailPreferencesRpcs } from "./email-preferences";
import { ReservationAvailabilityRpcs } from "./reservation-availability";

import { ReservationPricingRpcs } from "./reservation-pricing";

export const WorkspaceRpcs = EmailPreferencesRpcs.merge(
  CapabilitiesRpcs,
  EdgeGatewayRpcs,
  ReservationAvailabilityRpcs,
  ReservationPricingRpcs
);
