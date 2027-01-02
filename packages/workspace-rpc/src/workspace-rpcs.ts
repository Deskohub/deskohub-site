import { AccountRpcs } from "./account";
import { AccountDataExportRpcs } from "./account-data-export";
import { AccountPageRpcs } from "./account-page";
import { AdminAccessRpcs } from "./admin-access";
import { AdminCampaignsRpcs } from "./admin-campaigns";
import { AdminCustomersRpcs } from "./admin-customers";
import { AdminDiscountsRpcs } from "./admin-discounts";
import { AdminEmailsRpcs } from "./admin-emails";
import { AdminInvoicesRpcs } from "./admin-invoices";
import { AdminPassesRpcs } from "./admin-passes";
import { AdminPaymentsRpcs } from "./admin-payments";
import { AdminReservationsRpcs } from "./admin-reservations";
import { AnalyticsWarehouseRpcs } from "./analytics-warehouse";
import { AvatarRpcs } from "./avatar";
import { CapabilitiesRpcs } from "./capabilities";
import { CheckoutRpcs } from "./checkout";
import { ContactRpcs } from "./contact";
import { CustomerInvoicesRpcs } from "./customer-invoices";
import { EdgeGatewayRpcs } from "./edge-gateway";
import { EmailPreferencesRpcs } from "./email-preferences";
import { EmailWebhookRpcs } from "./email-webhooks";
import { GalleryRpcs } from "./gallery";
import { LegalRpcs } from "./legal";
import { MobileRpcs } from "./mobile";
import { PassesRpcs } from "./passes";
import { PassesCheckoutRpcs } from "./passes-checkout";
import { ReferralsRpcs } from "./referrals";
import { ReservationAccessRpcs } from "./reservation-access";
import { ReservationAvailabilityRpcs } from "./reservation-availability";
import { ReservationInviteeRpcs } from "./reservation-invitees";
import { ReservationInvoiceRpcs } from "./reservation-invoice";
import { ReservationPricingRpcs } from "./reservation-pricing";
import { SavedCardsRpcs } from "./saved-cards";
import { WebMcpRpcs } from "./web-mcp";
import { WithdrawalRpcs } from "./withdrawals";

export const WorkspaceRpcs = EmailPreferencesRpcs.merge(
  AccountRpcs,
  AccountPageRpcs,
  AccountDataExportRpcs,
  AdminAccessRpcs,
  AdminCampaignsRpcs,
  AdminCustomersRpcs,
  AdminDiscountsRpcs,
  AdminPassesRpcs,
  AdminEmailsRpcs,
  AdminInvoicesRpcs,
  AdminPaymentsRpcs,
  AdminReservationsRpcs,
  AnalyticsWarehouseRpcs,
  AvatarRpcs,
  CapabilitiesRpcs,
  CheckoutRpcs,
  ContactRpcs,
  CustomerInvoicesRpcs,
  EdgeGatewayRpcs,
  EmailWebhookRpcs,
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
  ReservationInviteeRpcs,
  SavedCardsRpcs,
  WebMcpRpcs,
  WithdrawalRpcs
);
