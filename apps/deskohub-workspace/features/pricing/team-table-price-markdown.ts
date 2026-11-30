import { type Locale, m } from "@/features/i18n";
import { markdownList, markdownListItem } from "@/shared/markdown/markdown";
import {
  getTeamTablePriceCopy,
  getTeamTablePriceSummary,
  type TeamTablePrice,
} from "./team-table-price";

export const teamTablePriceItems = (
  prices: ReadonlyArray<TeamTablePrice>,
  locale: Locale,
  label = ""
) =>
  prices.length === 0
    ? []
    : [
        ...prices.map((price) => {
          const { sale } = getTeamTablePriceCopy(price, locale);
          return markdownListItem(
            `${label}${getTeamTablePriceSummary(price, locale)}${sale ? ` ${sale}` : ""}`
          );
        }),
        markdownListItem(
          `${label}${m.pricingTeamTableBillingNote({}, { locale })}`
        ),
      ];

export const teamTablePriceMarkdown = (
  prices: ReadonlyArray<TeamTablePrice>,
  locale: Locale
) => markdownList(teamTablePriceItems(prices, locale));
