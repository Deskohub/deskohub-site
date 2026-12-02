import { AccountRpcs } from "./account";
import { AccountDataExportRpcs } from "./account-data-export";
import { AdminAccessRpcs } from "./admin-access";
import { AdminCustomersRpcs } from "./admin-customers";
import { AdminEmailsRpcs } from "./admin-emails";
import { AdminPaymentsRpcs } from "./admin-payments";
import { AnalyticsWarehouseRpcs } from "./analytics-warehouse";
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
import { PassesCheckoutRpcs } from "./passes-checkout";
import { ReferralsRpcs } from "./referrals";
import { ReservationAccessRpcs } from "./reservation-access";
import { ReservationAvailabilityRpcs } from "./reservation-availability";
import { ReservationInvoiceRpcs } from "./reservation-invoice";
import { ReservationPricingRpcs } from "./reservation-pricing";
import { WebMcpRpcs } from "./web-mcp";
import { WithdrawalRpcs } from "./withdrawals";

export const WorkspaceRpcs = EmailPreferencesRpcs.merge(
  AccountRpcs,
  AccountDataExportRpcs,
  AdminAccessRpcs,
  AdminCustomersRpcs,
  AdminEmailsRpcs,
  AdminPaymentsRpcs,
  AnalyticsWarehouseRpcs,
  AvatarRpcs,
  CapabilitiesRpcs,
  CheckoutRpcs,
  CustomerInvoicesRpcs,
  EdgeGatewayRpcs,
  GalleryRpcs,
  LegalRpcs,
  MobileRpcs,
  PassesRpcs,
  PassesCheckoutRpcs,
  ReferralsRpcs,
  ReservationAvailabilityRpcs,
  ReservationPricingRpcs,
  ReservationAccessRpcs,
  ReservationInvoiceRpcs,
  WebMcpRpcs,
  WithdrawalRpcs
);
