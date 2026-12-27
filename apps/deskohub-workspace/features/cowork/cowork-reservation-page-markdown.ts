import type { PublicOffering } from "@deskohub/workspace-domain/features/checkout/public-offerings";
import { workspaceProductTierCardMessages } from "@/features/checkout/product-catalog.i18n";
import { publicOfferingsMarkdown } from "@/features/checkout/public-offerings-markdown";
import {
  getUnprefixedPagePath,
  getWorkspacePageUrl,
  type Locale,
  m,
} from "@/features/i18n";
import { reservationPageMarkdown } from "@/features/reservation/reservation-page-markdown";
import {
  coworkReservationPath,
  tableReservationPath,
} from "@/features/reservation/routes";
import {
  type MarkdownBlocks,
  markdownHeading,
  markdownLink,
  markdownList,
  markdownListItem,
  markdownParagraph,
} from "@/shared/markdown/markdown";

/** Which alternatives to a day booking the page offers now. */
export interface CoworkReservationPageReleases {
  readonly passesReleased: boolean;
  readonly teamTablePublished: boolean;
}

/**
 * The cowork reservation page's offers, as its tier cards show them, then
 * the Team Table and the passes while they are released. The page's pass
 * cards open the purchase for the chosen desk; Markdown has no choice yet, so
 * it links to every pass price.
 */
export const coworkReservationPageMarkdown = (
  locale: Locale,
  offerings: ReadonlyArray<PublicOffering>,
  { passesReleased, teamTablePublished }: CoworkReservationPageReleases
): MarkdownBlocks =>
  reservationPageMarkdown({
    bookingLabel: m.landingHeroPrimaryCta({}, { locale }),
    locale,
    pathname: coworkReservationPath,
    products: [
      ...offerings
        .filter((offering) => offering.kind === "cowork")
        .flatMap((offering) => {
          const card = workspaceProductTierCardMessages[offering.tier];
          return [
            markdownHeading(2, offering.name),
            publicOfferingsMarkdown([offering], locale),
            markdownParagraph(offering.description),
            markdownParagraph(card.description({}, { locale })),
            markdownParagraph(card.perksLabel({}, { locale })),
            markdownList(
              card.perks.map(({ message }) =>
                markdownListItem(message({}, { locale }))
              )
            ),
          ];
        }),
      ...(teamTablePublished
        ? [
            markdownParagraph(
              m.coworkTeamTableCtaHeading({}, { locale }),
              " ",
              markdownLink(
                getWorkspacePageUrl(tableReservationPath),
                m.coworkTeamTableCtaAction({}, { locale })
              )
            ),
          ]
        : []),
      ...(passesReleased
        ? [
            markdownParagraph(
              markdownLink(
                getWorkspacePageUrl(getUnprefixedPagePath("/[locale]/pricing")),
                m.passPurchaseOffersHeading({}, { locale })
              )
            ),
          ]
        : []),
    ],
  });
