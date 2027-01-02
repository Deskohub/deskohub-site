import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { supportedLocales } from "@deskohub/i18n/locale-registry";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { type Browser, chromium } from "@playwright/test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Locale } from "@/features/i18n";
import {
  formatHtmlStyle,
  loadWorkspaceBrowserStyles,
  measurePageTextFit,
} from "@/shared/testing/browser-text-fit.test-utils";
import { nextFontLocal } from "@/shared/testing/next-font-local.test-utils";
import { playwrightChromiumAvailable } from "@/shared/testing/playwright-browser";
import { ReservationRepeatedBooking } from "./reservation-repeated-booking";

mock.module("next/font/local", () => nextFontLocal);
const { getLocaleFontStyle } = await import("@/features/i18n/locale-fonts");

const booking = {
  orderId: workspaceReservationIdSchema.make(
    "01a2d599-7790-7bd2-8eb2-f621aaff7ed6"
  ),
  bookingUrl: "/status",
};
const notices = [
  { ...booking, payment: "pending" },
  { ...booking, payment: "paid" },
  { ...booking, payment: "paid", noOtherPlace: true },
] as const;

/** The notices inside a form card, as the reservation page pads it. */
const render = (locale: Locale) =>
  renderToStaticMarkup(
    <main className="px-4">
      <div className="border p-6">
        {notices.map((notice) => (
          <ReservationRepeatedBooking
            booking={notice}
            key={`${notice.payment}-${"noOtherPlace" in notice}`}
            locale={locale}
            onBookAnother={() => undefined}
          />
        ))}
      </div>
    </main>
  );

describe.skipIf(!(await playwrightChromiumAvailable()))(
  "the notice about an own booking",
  () => {
    let browser: Browser;
    let css: string;
    beforeAll(async () => {
      css = await loadWorkspaceBrowserStyles();
      browser = await chromium.launch();
    }, 60_000);
    afterAll(() => browser.close());

    test.each(
      supportedLocales.flatMap((locale) =>
        ([100, 200] as const).map((size) => [locale, size] as const)
      )
    )(
      "keeps each text in its own box in %s at %i percent text",
      async (locale, size) => {
        const page = await browser.newPage({
          viewport: { width: 360, height: 780 },
        });
        try {
          await page.setContent(
            `<!doctype html><html lang="${locale}" style="${formatHtmlStyle({ ...getLocaleFontStyle(locale, '"Sculpin"') })}"><style>${css} html { font-size: ${size}% }</style><body>${render(locale)}`
          );
          const wideTexts = await page.evaluate(async () => {
            await document.fonts.ready;
            return [...document.querySelectorAll("h3, p")].flatMap((text) =>
              text.scrollWidth > text.clientWidth ? [text.textContent] : []
            );
          });
          expect(wideTexts).toEqual([]);
          expect(
            await measurePageTextFit(page, {
              checkAllBoxes: true,
              rootSelector: "body",
            })
          ).toEqual({ docOverflow: 0, problems: [] });
        } finally {
          await page.close();
        }
      }
    );
  }
);
