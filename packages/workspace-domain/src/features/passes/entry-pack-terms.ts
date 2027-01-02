import { coworkEntryPackBookingNotice } from "@deskohub/i18n/messages/workspace/en-US.json";
import { formatMoney } from "../../shared/money/money";
import { entryPackCoffeePrice } from "./entry-pack-discovery";
import { entryPackOffers } from "./pass-offer";

const validity = entryPackOffers
  .filter(({ product }) => product.tier === "open-space")
  .map(
    ({ product, validityMonths }) =>
      `${product.size} entries for ${validityMonths} months`
  )
  .join(" and ");

/**
 * What the website tells a buyer choosing a pack, in English for an assistant.
 * The command line reads it from the Workspace it's pointed at: an installed
 * version would keep quoting the figures it was built with.
 */
export const entryPackTerms = `An Entry pack is valid from the day of purchase: ${validity}. Coffee is included with a reserved desk and costs ${formatMoney(entryPackCoffeePrice, "en-US")} a day in Open Space, optional when booking. ${coworkEntryPackBookingNotice.replaceAll(/<\/?contact>/g, "")}`;
