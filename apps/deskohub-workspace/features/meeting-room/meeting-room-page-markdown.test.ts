import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { workspaceMeetingRoomCatalog } from "@/features/checkout/meeting-room-product-catalog";
import { advertisedCatalogOfferings } from "@/features/checkout/public-offerings.test-utils";
import { type Locale, locales, m } from "@/features/i18n";
import { serializeMarkdown } from "@/shared/markdown/markdown";
import {
  markdownLinkUrls,
  markdownPlainText,
  messagePlainText,
} from "@/shared/markdown/markdown.test-utils";
import { meetingRoomPageMarkdown } from "./meeting-room-page-markdown";
import { getMeetingRoomPrices } from "./meeting-room-prices";

const sources = (locale: Locale, discountValue = 0) => ({
  offerings: Effect.succeed(
    advertisedCatalogOfferings({ discountValue, locale })
  ),
});

test("shows a sale beside the price it lowers", async () => {
  const markdown = serializeMarkdown(
    await Effect.runPromise(
      meetingRoomPageMarkdown("en-US", sources("en-US", 5_000))
    )
  );
  const text = markdownPlainText(markdown);

  for (const { sale } of getMeetingRoomPrices(
    advertisedCatalogOfferings({ discountValue: 5_000, locale: "en-US" }),
    "en-US"
  )) {
    expect(sale).toBeDefined();
    expect(text).toContain((sale ?? "").replace(/\s/g, " "));
  }
});

// Left out on purpose: the metadata title and description, which the page
// sends as metadata; the decorative eyebrows (meetingRoomHeroEyebrow,
// meetingRoomSpecificationsEyebrow, meetingRoomGalleryEyebrow); the hero
// image's alt text, its caption overlay (meetingRoomHeroModeLabel,
// meetingRoomHeroModeValue) and the facts list's label
// (meetingRoomFactsLabel); and the photo gallery with its in-page link
// (meetingRoomGalleryCta, meetingRoomGalleryTitle,
// meetingRoomGalleryOpenImage, meetingRoomPhotosComingSoon).
describe.each(locales)("meetingRoomPageMarkdown in %s", (locale) => {
  test("shows the hero, every specification and the booking section in page order", async () => {
    const markdown = serializeMarkdown(
      await Effect.runPromise(meetingRoomPageMarkdown(locale, sources(locale)))
    );
    const prices = getMeetingRoomPrices(
      advertisedCatalogOfferings({ locale }),
      locale
    ).map(({ duration, price }) => `${duration}: ${price}`.replace(/\s/g, " "));

    expect(prices).toHaveLength(workspaceMeetingRoomCatalog.length);
    expect(markdownPlainText(markdown)).toBe(
      [
        `${m.meetingRoomHeroTitle({}, { locale })} ${m.meetingRoomHeroTitleAccent({}, { locale })}`,
        m.meetingRoomHeroIntro({}, { locale }),
        m.meetingRoomFactCapacity({}, { locale }),
        m.meetingRoomFactPrivacy({}, { locale }),
        m.meetingRoomReservationCta({}, { locale }),
        m.meetingRoomSpecificationsTitle({}, { locale }),
        m.meetingRoomSpecificationsIntro({}, { locale }),
        m.meetingRoomSpecCapacityTitle({}, { locale }),
        m.meetingRoomSpecCapacityText({}, { locale }),
        m.meetingRoomSpecPrivacyTitle({}, { locale }),
        m.meetingRoomSpecPrivacyText({}, { locale }),
        m.meetingRoomSpecWifiTitle({}, { locale }),
        m.meetingRoomSpecWifiText({}, { locale }),
        m.meetingRoomSpecAccessTitle({}, { locale }),
        m.meetingRoomSpecAccessText({}, { locale }),
        m.meetingRoomBookingTitle({}, { locale }),
        ...prices,
        messagePlainText(m.meetingRoomBookingText({}, { locale })),
        messagePlainText(m.meetingRoomTtrpgNote({}, { locale })),
        m.meetingRoomReservationCta({}, { locale }),
      ].join("\n")
    );
    expect(markdown).toStartWith("# ");
    expect(markdown).toContain(
      `\n### ${m.meetingRoomSpecAccessTitle({}, { locale })}\n`
    );
  });

  test("links the reservation calls to action to the booking page and the notes to pricing and the TTRPG room", async () => {
    const markdown = serializeMarkdown(
      await Effect.runPromise(meetingRoomPageMarkdown(locale, sources(locale)))
    );

    expect(markdownLinkUrls(markdown)).toEqual([
      "https://workspace.deskohub.cz/reservation/meeting-room",
      "https://workspace.deskohub.cz/pricing",
      "https://workspace.deskohub.cz/ttrpg-room",
      "https://workspace.deskohub.cz/reservation/meeting-room",
    ]);
  });
});
