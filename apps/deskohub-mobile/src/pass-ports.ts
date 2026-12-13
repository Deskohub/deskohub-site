import type PassesRoute from "../app/(account)/(tabs)/account/passes";
import type ReservationsListRoute from "../app/(account)/(tabs)/reservations/index";
import type UnlimitedAccessRoute from "../app/(account)/passes/access/[passId]";
import type PassPurchaseStatusRoute from "../app/(account)/passes/purchases/[orderId]";
import type { HeldEntryPackCard } from "./passes/held-pass-cards";
import type {
  GiftClaimInstructions,
  GiftPurchaseCard,
} from "./passes/passes-screen";
import type { UnlimitedChoices } from "./passes/purchase/choose/unlimited-choices";
import type { PassPurchaseAgreement } from "./passes/purchase/pass-purchase-agreement";
import type { PassPurchaseCode } from "./passes/purchase/pass-purchase-code";
import type { PassPurchaseDetails } from "./passes/purchase/pass-purchase-details";

export type AppPassBindings = {
  offers: typeof import("./passes/pass-offer-cards").PassOfferCards;
  startDates: typeof UnlimitedChoices;
  buyPack: typeof import("../app/(account)/passes/entry-pack").default;
  buyUnlimited: typeof import("../app/(account)/passes/unlimited").default;
  gift: typeof PassPurchaseDetails;
  claimGift: typeof GiftClaimInstructions;
  resendGift: typeof GiftPurchaseCard;
  reviewPrice: typeof PassPurchaseCode;
  pay: typeof PassPurchaseAgreement;
  status: typeof PassPurchaseStatusRoute;
  holdings: typeof PassesRoute;
  redeem: typeof HeldEntryPackCard;
  funding: typeof ReservationsListRoute;
  access: typeof UnlimitedAccessRoute;
  extend: typeof import("./passes/held-pass-cards").HeldUnlimitedPassCard;
};
