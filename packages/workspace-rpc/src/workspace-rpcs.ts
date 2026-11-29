import { AccountRpcs } from "./account";
import { AdminAccessRpcs } from "./admin-access";
import { AdminPaymentsRpcs } from "./admin-payments";
import { AvatarRpcs } from "./avatar";
import { CapabilitiesRpcs } from "./capabilities";
import { CheckoutRpcs } from "./checkout";
import { CustomerInvoicesRpcs } from "./customer-invoices";
import { EdgeGatewayRpcs } from "./edge-gateway";
import { EmailPreferencesRpcs } from "./email-preferences";
import { GalleryRpcs } from "./gallery";
import { LegalRpcs } from "./legal";
import { MobileRpcs } from "./mobile";
import { PassesRpcs } from "./passes";
import { ReferralsRpcs } from "./referrals";
import { ReservationAccessRpcs } from "./reservation-access";
import { ReservationAvailabilityRpcs } from "./reservation-availability";
import { ReservationInvoiceRpcs } from "./reservation-invoice";
import { ReservationPricingRpcs } from "./reservation-pricing";

export const WorkspaceRpcs = EmailPreferencesRpcs.merge(
  AccountRpcs,
  AdminAccessRpcs,
  AdminPaymentsRpcs,
  AvatarRpcs,
  CapabilitiesRpcs,
  CheckoutRpcs,
  CustomerInvoicesRpcs,
  EdgeGatewayRpcs,
  GalleryRpcs,
  LegalRpcs,
  MobileRpcs,
  PassesRpcs,
  ReferralsRpcs,
  ReservationAvailabilityRpcs,
  ReservationPricingRpcs,
  ReservationAccessRpcs,
  ReservationInvoiceRpcs
);
