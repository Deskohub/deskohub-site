import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { supportedLocales } from "@deskohub/i18n/locale-registry";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { type Browser, chromium } from "@playwright/test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Locale } from "@/features/i18n";
import { playwrightChromiumAvailable } from "@/shared/testing/playwright-browser";
import { compileWorkspaceAppStyles } from "@/shared/testing/workspace-app-styles.test-utils";
import { ReservationRepeatedBooking } from "./reservation-repeated-booking";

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
      const font = await readFile(
        join(import.meta.dir, "../../../assets/fonts/Sculpin/regular.woff2")
      );
      css = `@font-face { font-family: Sculpin; font-weight: 300 900; src: url(data:font/woff2;base64,${font.toString("base64")}) }
        :root { --font-sculpin: Sculpin }
        ${await compileWorkspaceAppStyles()}`;
      browser = await chromium.launch();
    }, 60_000);
    afterAll(() => browser.close());

    test.each(
      supportedLocales.flatMap((locale) =>
        ([100, 200] as const).map((size) => [locale, size] as const)
      )
    )("keeps each text in its own box in %s at %i%%", async (locale, size) => {
      const page = await browser.newPage({
        viewport: { width: 360, height: 780 },
      });
      try {
        await page.setContent(
          `<!doctype html><html lang="${locale}"><style>${css} html { font-size: ${size}% }</style><body>${render(locale)}`
        );
        const overflowing = await page.evaluate(async () => {
          await document.fonts.ready;
          const texts = [...document.querySelectorAll("h3, p, a, button")];
          return texts.flatMap((element) => {
            const style = getComputedStyle(element);
            const box = element.getBoundingClientRect();
            const left = box.left + Number.parseFloat(style.paddingLeft);
            const right = box.right - Number.parseFloat(style.paddingRight);
            const range = document.createRange();
            range.selectNodeContents(element);
            const over = Math.max(
              ...[...range.getClientRects()].flatMap((line) => [
                left - line.left,
                line.right - right,
              ])
            );
            return over > 1 ? [`${element.tagName} ${Math.round(over)}`] : [];
          });
        });
        expect(overflowing).toEqual([]);
      } finally {
        await page.close();
      }
    });
  }
);
