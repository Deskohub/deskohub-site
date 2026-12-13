import type { AccountPassesPanel } from "./account/components/account-passes";
import type { AccountUnlimitedPassCard } from "./account/components/account-unlimited-pass";
import type { ReservationHistory } from "./account/components/reservation-history";
import type { entryPackGiftInvitationWithTransport } from "./passes/backend/passes-transport.server";
import type { EntryPackBookingNotice } from "./passes/components/entry-pack-booking-notice";
import type { EntryPackStatusPage } from "./passes/components/entry-pack-status-page";
import type { PassPurchaseDetails } from "./passes/components/pass-purchase-details";
import type { UnlimitedAccessPage } from "./passes/components/unlimited-access-page";
import type {
  beginEntryPackCheckout,
  beginUnlimitedCheckout,
  getUnlimitedCheckoutAvailability,
  payEntryPackCheckout,
  payUnlimitedCheckout,
  repriceEntryPackCheckout,
  repriceUnlimitedCheckout,
} from "./passes/entry-pack-checkout-actions";
import type { resendEntryPackInvitation } from "./passes/entry-pack-gift-actions";
import type { PricingPage } from "./pricing";

export type WebsitePassBindings = {
  offers: typeof PricingPage;
  startDates: typeof getUnlimitedCheckoutAvailability;
  buyPack: typeof beginEntryPackCheckout;
  buyUnlimited: typeof beginUnlimitedCheckout;
  gift: typeof PassPurchaseDetails;
  claimGift: typeof entryPackGiftInvitationWithTransport;
  resendGift: typeof resendEntryPackInvitation;
  reviewPrice:
    | typeof repriceEntryPackCheckout
    | typeof repriceUnlimitedCheckout;
  pay: typeof payEntryPackCheckout | typeof payUnlimitedCheckout;
  status: typeof EntryPackStatusPage;
  holdings: typeof AccountPassesPanel;
  redeem: typeof EntryPackBookingNotice;
  funding: typeof ReservationHistory;
  access: typeof UnlimitedAccessPage;
  extend: typeof AccountUnlimitedPassCard;
};
