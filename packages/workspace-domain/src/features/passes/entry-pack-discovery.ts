import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import { moneyShareRoundedUp } from "../../shared/money/money";
import { getWorkspaceProductCoffeeLinePriceForTier } from "../checkout/product-catalog";
import type { entryPackOffers, PassTier } from "./pass-offer";

export const getEntryPackPurchasePath = (locale: Locale, tier: PassTier) =>
  `/${locale}/passes/entry-pack?tier=${tier}`;

export const getEntryPackPricePerDay = ({
  price,
  product,
}: (typeof entryPackOffers)[number]) =>
  moneyShareRoundedUp(price, 1, product.size);

/** What coffee adds to a day booked with an Open Space pack. */
export const entryPackCoffeePrice =
  getWorkspaceProductCoffeeLinePriceForTier("open-space");
