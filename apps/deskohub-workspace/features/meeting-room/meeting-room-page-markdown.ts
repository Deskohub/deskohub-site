import type { PublicOffering } from "@deskohub/workspace-domain/features/checkout/public-offerings";
import { Effect } from "effect";
import {
  getUnprefixedPagePath,
  getWorkspacePageUrl,
  type Locale,
  m,
} from "@/features/i18n";
import type { PublicPageMarkdownSources } from "@/features/public-pages/public-page-markdown";
import { meetingRoomReservationPath } from "@/features/reservation/routes";
import {
  type MarkdownBlocks,
  markdownHeading,
  markdownInterpolate,
  markdownLink,
  markdownList,
  markdownListItem,
  markdownParagraph,
  markdownStrong,
} from "@/shared/markdown/markdown";
import { getMeetingRoomPrices } from "./meeting-room-prices";
import { getMeetingRoomSpecifications } from "./meeting-room-specifications";

const meetingRoomPricesMarkdown = (
  locale: Locale,
  offerings: ReadonlyArray<PublicOffering>
): MarkdownBlocks => {
  const prices = getMeetingRoomPrices(offerings, locale);
  return prices.length > 0
    ? [
        markdownList(
          prices.map(({ duration, price, sale }) =>
            markdownListItem(
              markdownStrong(duration),
              `: ${price}${sale ? `. ${sale}` : ""}`
            )
          )
        ),
      ]
    : [];
};

/**
 * The meeting room page's facts as Markdown: the hero, the specifications
 * and the closing booking section with its prices. The gallery is images only, so it stays
 * out.
 */
export const meetingRoomPageMarkdown = (
  locale: Locale,
  { offerings }: Pick<PublicPageMarkdownSources, "offerings">
): Effect.Effect<MarkdownBlocks> =>
  Effect.map(offerings, (loaded) => [
    markdownHeading(
      1,
      m.meetingRoomHeroTitle({}, { locale }),
      " ",
      m.meetingRoomHeroTitleAccent({}, { locale })
    ),
    markdownParagraph(m.meetingRoomHeroIntro({}, { locale })),
    markdownList([
      markdownListItem(m.meetingRoomFactCapacity({}, { locale })),
      markdownListItem(m.meetingRoomFactPrivacy({}, { locale })),
    ]),
    markdownParagraph(
      markdownLink(
        getWorkspacePageUrl(meetingRoomReservationPath),
        m.meetingRoomReservationCta({}, { locale })
      )
    ),
    markdownHeading(2, m.meetingRoomSpecificationsTitle({}, { locale })),
    markdownParagraph(m.meetingRoomSpecificationsIntro({}, { locale })),
    ...getMeetingRoomSpecifications(locale).flatMap((specification) => [
      markdownHeading(3, specification.title),
      markdownParagraph(specification.text),
    ]),
    markdownHeading(2, m.meetingRoomBookingTitle({}, { locale })),
    ...meetingRoomPricesMarkdown(locale, loaded),
    markdownParagraph(
      ...markdownInterpolate(m.meetingRoomBookingText({}, { locale }), {
        pricing: (content) =>
          markdownLink(
            getWorkspacePageUrl(getUnprefixedPagePath("/[locale]/pricing")),
            ...content
          ),
      })
    ),
    markdownParagraph(
      ...markdownInterpolate(m.meetingRoomTtrpgNote({}, { locale }), {
        ttrpg: (content) =>
          markdownLink(
            getWorkspacePageUrl(getUnprefixedPagePath("/[locale]/ttrpg-room")),
            ...content
          ),
      })
    ),
    markdownParagraph(
      markdownLink(
        getWorkspacePageUrl(meetingRoomReservationPath),
        m.meetingRoomReservationCta({}, { locale })
      )
    ),
  ]);
