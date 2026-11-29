import { CapabilitiesRpcs } from "./capabilities";
import { EdgeGatewayRpcs } from "./edge-gateway";
import { EmailPreferencesRpcs } from "./email-preferences";
import { ReservationAccessRpcs } from "./reservation-access";
import { ReservationAvailabilityRpcs } from "./reservation-availability";
import { ReservationInvoiceRpcs } from "./reservation-invoice";
import { ReservationPricingRpcs } from "./reservation-pricing";

export const WorkspaceRpcs = EmailPreferencesRpcs.merge(
  CapabilitiesRpcs,
  EdgeGatewayRpcs,
  ReservationAvailabilityRpcs,
  ReservationPricingRpcs,
  ReservationAccessRpcs,
  ReservationInvoiceRpcs
);
