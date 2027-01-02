import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { locales, m } from "@/features/i18n";
import { serializeMarkdown } from "@/shared/markdown/markdown";
import {
  markdownLinkUrls,
  markdownPlainText,
  messagePlainText,
} from "@/shared/markdown/markdown.test-utils";
import { ttrpgRoomPageMarkdown } from "./ttrpg-room-page-markdown";

const render = async (
  locale: (typeof locales)[number],
  meetingRoomPublished = true
) =>
  serializeMarkdown(
    await Effect.runPromise(
      ttrpgRoomPageMarkdown(locale, {
        isPublished: (pathname) =>
          pathname !== "/meeting-room" || meetingRoomPublished,
      })
    )
  );

// Left out on purpose: the metadata title and description, which the page
// sends as metadata, and the photo carousels (ttrpgRoomCarouselOpen,
// ttrpgRoomPhotosComingSoon).
describe.each(locales)("ttrpgRoomPageMarkdown in %s", (locale) => {
  test("shows the lead, the room with its capacity, description and call to action, then the session notes", async () => {
    const markdown = await render(locale);

    expect(markdownPlainText(markdown)).toBe(
      [
        m.ttrpgRoomHeroTitle({}, { locale }),
        m.ttrpgRoomHeroLead({}, { locale }),
        m.ttrpgRoomWorkspaceChoiceTitle({}, { locale }),
        m.ttrpgRoomWorkspaceRoomLabel({}, { locale }),
        m.ttrpgRoomWorkspaceCapacity({}, { locale }),
        m.ttrpgRoomWorkspaceChoiceText({}, { locale }),
        messagePlainText(m.ttrpgRoomPricingNote({}, { locale })),
        m.ttrpgRoomWorkspaceCta({}, { locale }),
        m.ttrpgRoomGalleryTitle({}, { locale }),
        m.ttrpgRoomGalleryText({}, { locale }),
        `${m.ttrpgRoomBookingNote({}, { locale })} ${m.ttrpgRoomBookingNoteLink({}, { locale })}`,
        messagePlainText(m.ttrpgRoomMeetingRoomNote({}, { locale })),
      ].join("\n")
    );
    expect(markdown).toStartWith(`# ${m.ttrpgRoomHeroTitle({}, { locale })}`);
  });

  test("links the room to its prices and booking and the notes to contact and the meeting room", async () => {
    expect(markdownLinkUrls(await render(locale))).toEqual([
      "https://workspace.deskohub.cz/pricing",
      "https://workspace.deskohub.cz/reservation/meeting-room",
      "https://workspace.deskohub.cz/contact",
      "https://workspace.deskohub.cz/meeting-room",
    ]);
  });

  test("leaves out the meeting room note while that page is unpublished", async () => {
    const markdown = await render(locale, false);

    expect(markdownLinkUrls(markdown)).not.toContain(
      "https://workspace.deskohub.cz/meeting-room"
    );
    expect(markdownPlainText(markdown)).not.toContain(
      messagePlainText(m.ttrpgRoomMeetingRoomNote({}, { locale }))
    );
  });
});
