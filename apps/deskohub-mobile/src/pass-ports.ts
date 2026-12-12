import type { ReservationsListScreen } from "./account/reservations/reservations-list-screen";
import type { HeldEntryPackCard } from "./passes/held-pass-cards";
import type {
  GiftClaimInstructions,
  GiftPurchaseCard,
  PassesScreen,
  PassPurchaseLinks,
} from "./passes/passes-screen";
import type { UnlimitedChoices } from "./passes/purchase/choose/unlimited-choices";
import type { PassPurchaseAgreement } from "./passes/purchase/pass-purchase-agreement";
import type { PassPurchaseCode } from "./passes/purchase/pass-purchase-code";
import type { PassPurchaseDetails } from "./passes/purchase/pass-purchase-details";

import type { PassPurchaseStatusScreen } from "./passes/purchase/status/pass-purchase-status-screen";
import type { UnlimitedAccessScreen } from "./passes/unlimited-access-screen";

export type AppPassBindings = {
  offers: typeof PassPurchaseLinks;
  startDates: typeof UnlimitedChoices;
  buyPack: typeof import("../app/(account)/passes/entry-pack").default;
  buyUnlimited: typeof import("../app/(account)/passes/unlimited").default;
  gift: typeof PassPurchaseDetails;
  claimGift: typeof GiftClaimInstructions;
  resendGift: typeof GiftPurchaseCard;
  reviewPrice: typeof PassPurchaseCode;
  pay: typeof PassPurchaseAgreement;
  status: typeof PassPurchaseStatusScreen;
  holdings: typeof PassesScreen;
  redeem: typeof HeldEntryPackCard;
  funding: typeof ReservationsListScreen;
  access: typeof UnlimitedAccessScreen;
  extend: typeof import("./passes/held-pass-cards").HeldUnlimitedPassCard;
};
