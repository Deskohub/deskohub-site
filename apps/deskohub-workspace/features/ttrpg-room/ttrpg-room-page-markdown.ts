import { Effect } from "effect";
import {
  getUnprefixedPagePath,
  getWorkspacePageUrl,
  type Locale,
  m,
} from "@/features/i18n";
import type { PublicPageMarkdownSources } from "@/features/public-pages/public-page-markdown";
import {
  type MarkdownBlocks,
  markdownHeading,
  markdownInterpolate,
  markdownLink,
  markdownParagraph,
} from "@/shared/markdown/markdown";
import { getTtrpgRoom } from "./ttrpg-room";

/**
 * The TTRPG room page as Markdown: the lead, the room, then the notes on
 * longer sessions and on whether the room fits.
 */
export const ttrpgRoomPageMarkdown = (
  locale: Locale,
  { isPublished }: Pick<PublicPageMarkdownSources, "isPublished">
): Effect.Effect<MarkdownBlocks> => {
  const room = getTtrpgRoom(locale);

  return Effect.succeed([
    markdownHeading(1, m.ttrpgRoomHeroTitle({}, { locale })),
    markdownParagraph(m.ttrpgRoomHeroLead({}, { locale })),
    markdownHeading(2, room.title),
    markdownParagraph(room.eyebrow),
    markdownParagraph(room.seats),
    markdownParagraph(room.description),
    markdownParagraph(
      ...markdownInterpolate(m.ttrpgRoomPricingNote({}, { locale }), {
        pricing: (content) =>
          markdownLink(
            getWorkspacePageUrl(getUnprefixedPagePath("/[locale]/pricing")),
            ...content
          ),
      })
    ),
    markdownParagraph(markdownLink(getWorkspacePageUrl(room.href), room.cta)),
    markdownHeading(2, m.ttrpgRoomGalleryTitle({}, { locale })),
    markdownParagraph(m.ttrpgRoomGalleryText({}, { locale })),
    markdownParagraph(
      m.ttrpgRoomBookingNote({}, { locale }),
      " ",
      markdownLink(
        getWorkspacePageUrl(getUnprefixedPagePath("/[locale]/contact")),
        m.ttrpgRoomBookingNoteLink({}, { locale })
      )
    ),
    ...(isPublished("/meeting-room")
      ? [
          markdownParagraph(
            ...markdownInterpolate(m.ttrpgRoomMeetingRoomNote({}, { locale }), {
              meetingRoom: (content) =>
                markdownLink(
                  getWorkspacePageUrl(
                    getUnprefixedPagePath("/[locale]/meeting-room")
                  ),
                  ...content
                ),
            })
          ),
        ]
      : []),
  ]);
};
