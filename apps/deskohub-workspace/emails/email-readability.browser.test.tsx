import "@/shared/testing/workspace-test-env";

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { supportedLocales } from "@deskohub/i18n/locale-registry";
import { testEmailAddress } from "@deskohub/test-email";
import {
  contactBusinessPreviewProps,
  createContractWithdrawalNoticePreviewProps,
  createCustomerReservationPreviewProps,
  createReservationCancellationPreviewProps,
} from "@deskohub/workspace-backend/emails/_fixtures/preview-props";
import {
  createReservationInvitationPreviewProps,
  createReservationInviteeCancellationPreviewProps,
} from "@deskohub/workspace-backend/emails/_fixtures/reservation-invitee-preview-props";
import { ContactBusinessEmail } from "@deskohub/workspace-backend/emails/contact-business";
import { ContractWithdrawalNoticeEmail } from "@deskohub/workspace-backend/emails/contract-withdrawal-notice";
import { CustomerReservationEmail } from "@deskohub/workspace-backend/emails/customer-reservation";
import { EntryPackGiftInvitationEmail } from "@deskohub/workspace-backend/emails/entry-pack-gift-invitation";
import { ReservationCancellationEmail } from "@deskohub/workspace-backend/emails/reservation-cancellation";
import { ReservationInvitationEmail } from "@deskohub/workspace-backend/emails/reservation-invitation";
import { ReservationInviteeCancellationEmail } from "@deskohub/workspace-backend/emails/reservation-invitee-cancellation";
import { WorkspaceCampaignEmail } from "@deskohub/workspace-backend/emails/workspace-campaign";
import { type Browser, chromium } from "@playwright/test";
import { Result } from "effect";
import { render } from "react-email";
import { CampaignBodyContent } from "@/features/email-campaigns/body/campaign-body-content";
import { renderEmailContent } from "@/features/emails/body/email-content";
import {
  emailDocumentFixture,
  emailFixtureValues,
} from "@/features/emails/body/email-document.test-utils";
import type { Locale } from "@/features/i18n";
import { playwrightChromiumAvailable } from "@/shared/testing/playwright-browser";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import { workspaceCampaignPreviewProps } from "./_fixtures/workspace-campaign-preview-props";

const chromiumAvailable = await playwrightChromiumAvailable();
let browser: Browser | undefined;

beforeAll(async () => {
  if (chromiumAvailable) browser = await chromium.launch({ headless: true });
});

afterAll(async () => {
  await browser?.close();
});

const passOffer = (product: string) => ({
  type: "passOffer",
  attrs: { product, detail: "Synthetic detail" },
});

/** Emails that between them show every shared block, button and card. */
const emailsIn = (locale: Locale) => {
  const { footer } = workspaceCampaignPreviewProps;
  const campaign = { footer, locale, preview: "Synthetic" };
  return [
    <CustomerReservationEmail
      key="reservation"
      {...createCustomerReservationPreviewProps()}
      locale={locale}
    />,
    <ReservationCancellationEmail
      key="cancellation"
      {...createReservationCancellationPreviewProps()}
      locale={locale}
    />,
    <ReservationInvitationEmail
      key="invitation"
      {...createReservationInvitationPreviewProps()}
      locale={locale}
    />,
    <ReservationInviteeCancellationEmail
      key="invitee-cancellation"
      {...createReservationInviteeCancellationPreviewProps()}
      locale={locale}
    />,
    <EntryPackGiftInvitationEmail
      buyerName="Synthetic Buyer"
      claimUrl="https://workspace.deskohub.cz/claim"
      entryCount={5}
      holderEmail={testEmailAddress("a-long-synthetic-holder-address")}
      key="gift"
      locale={locale}
      tier="open-space"
      validUntil={plainDateStringSchema.make("2027-03-02")}
    />,
    <WorkspaceCampaignEmail
      key="library"
      {...campaign}
      body={
        Result.getOrThrow(
          renderEmailContent({
            document: emailDocumentFixture,
            locale,
            values: emailFixtureValues,
          })
        ).body
      }
    />,
    <WorkspaceCampaignEmail
      key="offers"
      {...campaign}
      body={
        <CampaignBodyContent
          body={{
            formatVersion: 1,
            doc: {
              type: "doc",
              content: [passOffer("entry-pack"), passOffer("unlimited")],
            },
          }}
          locale={locale}
        />
      }
    />,
  ];
};

const staffEmails = [
  <ContactBusinessEmail key="contact" {...contactBusinessPreviewProps} />,
  <ContractWithdrawalNoticeEmail
    key="withdrawal"
    {...createContractWithdrawalNoticePreviewProps()}
  />,
];

/**
 * Text under 4.5:1 as written and as darkened by a mail client, which inverts
 * lightness of either every colour or only light fills and dark text, never
 * of a gradient; and words that break although a whole line would hold them.
 */
const measure = () => {
  type Colour = readonly number[];
  const colours = (css: string): Colour[] =>
    [...css.matchAll(/rgba?\(([^)]*)\)/g)].map((match) =>
      (match[1] ?? "").split(",").map(Number)
    );
  const opaque = (colour: Colour) => (colour[3] ?? 1) === 1;
  const extremes = ([r = 0, g = 0, b = 0]: Colour) =>
    Math.max(r, g, b) + Math.min(r, g, b);
  const light = (colour: Colour) => extremes(colour) > 255;
  const inverted = (colour: Colour) =>
    colour.slice(0, 3).map((channel) => channel + 255 - extremes(colour));
  const luminance = (colour: Colour) => {
    const [r = 0, g = 0, b = 0] = colour.map((channel) => {
      const value = channel / 255;
      return value <= 0.04045
        ? value / 12.92
        : ((value + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (one: Colour, other: Colour) => {
    const [a, b] = [luminance(one) + 0.05, luminance(other) + 0.05];
    return Math.max(a, b) / Math.min(a, b);
  };
  const clients = {
    unchanged: (colour) => colour,
    partial: (colour, fill) =>
      light(colour) === fill ? inverted(colour) : colour,
    full: (colour) => inverted(colour),
  } satisfies Record<string, (colour: Colour, fill: boolean) => Colour>;

  const faint = new Set<string>();
  const split = new Set<string>();
  const canvas = document.createElement("canvas").getContext("2d");
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.textContent ?? "";
    const range = document.createRange();
    range.selectNodeContents(node);
    const element = node.parentElement;
    // The hidden inbox preview and spacing characters show nothing.
    if (!element || !/[\p{L}\p{N}]/u.test(text)) continue;
    if (range.getBoundingClientRect().height < 2) continue;
    if (element.closest("[data-skip-in-text]")) continue;
    const style = getComputedStyle(element);
    if (style.opacity === "0") continue;

    let fill: Colour = [255, 255, 255];
    let gradient: Colour[] = [];
    for (let at: Element | null = element; at; at = at.parentElement) {
      const { backgroundColor, backgroundImage } = getComputedStyle(at);
      if (gradient.length === 0) gradient = colours(backgroundImage);
      const [colour] = colours(backgroundColor);
      if (colour && opaque(colour)) {
        fill = colour;
        break;
      }
    }
    const [ink = [0, 0, 0]] = colours(style.color);
    for (const [client, repaint] of Object.entries(clients)) {
      const behind =
        gradient.length > 0 ? gradient.filter(opaque) : [repaint(fill, true)];
      for (const colour of behind) {
        const ratio = contrast(repaint(ink, false), colour);
        if (ratio < 4.5)
          faint.add(`${client} ${ratio.toFixed(2)}: ${text.slice(0, 30)}`);
      }
    }

    // A hyphen, dash, dot or slash is an ordinary place to wrap.
    for (const word of text.matchAll(/[^\s\-–—/·]+/g)) {
      range.setStart(node, word.index);
      range.setEnd(node, word.index + word[0].length);
      const lines = new Set(
        [...range.getClientRects()].map(({ top }) => Math.round(top))
      );
      if (lines.size < 2 || /[@_]/.test(word[0]) || !canvas) continue;
      canvas.font = style.font;
      // The body column is 58 pixels narrower than the screen.
      if (canvas.measureText(word[0]).width <= innerWidth - 58)
        split.add(word[0]);
    }
  }
  return {
    faint: [...faint],
    split: [...split],
    sideways: document.documentElement.scrollWidth > innerWidth,
  };
};

const readable = { faint: [], split: [], sideways: false };

const measureAll = async (emails: readonly React.ReactElement[]) => {
  if (!browser) throw new Error("Chromium did not launch");
  const page = await browser.newPage();
  const results: { width: number; result: ReturnType<typeof measure> }[] = [];
  try {
    await page.route("**/*", (route) => route.abort());
    for (const email of emails) {
      await page.setContent(await render(email));
      for (const width of [320, 390]) {
        await page.setViewportSize({ width, height: 800 });
        results.push({ width, result: await page.evaluate(measure) });
      }
    }
  } finally {
    await page.close();
  }
  return results;
};

describe.skipIf(!chromiumAvailable)("Workspace emails on a phone", () => {
  test.each(supportedLocales)(
    "keep text readable when darkened and words whole in %s",
    async (locale) => {
      for (const { result } of await measureAll(emailsIn(locale))) {
        expect(result).toEqual(readable);
      }
    }
  );

  test("keep staff emails readable too", async () => {
    for (const { result } of await measureAll(staffEmails)) {
      expect(result).toEqual(readable);
    }
  });
});
