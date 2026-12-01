import { describe, expect, test } from "bun:test";
import { formatDisjunctiveList } from "@deskohub/i18n";
import { renderToStaticMarkup } from "react-dom/server";
import { type Locale, m } from "@/features/i18n";
import { formatMoney } from "@/shared/money/money";
import {
  buildCoworkTeamTableOffer,
  CoworkTeamTableCta,
} from "./cowork-team-table-cta";

const markupOf = (text: string) => renderToStaticMarkup(text);

const seatList = (seatCounts: readonly number[], locale: Locale) =>
  formatDisjunctiveList(seatCounts.map(String), locale);

const seatsLabelMarkup = (seatCounts: readonly number[], locale: Locale) =>
  `class="sr-only">${markupOf(
    m.coworkTeamTableCtaSeatsLabel(
      { seats: seatList(seatCounts, locale) },
      { locale }
    )
  )}</span>`;

const copyMarkup = (
  offer: NonNullable<ReturnType<typeof buildCoworkTeamTableOffer>>,
  locale: Locale
) => ({
  heading: markupOf(m.coworkTeamTableCtaHeading({}, { locale })),
  fromPrice: markupOf(
    m.coworkTeamTableCtaFromPrice(
      { price: formatMoney(offer.minFirstHourAmount, locale) },
      { locale }
    )
  ),
  action: markupOf(m.coworkTeamTableCtaAction({}, { locale })),
});

describe("buildCoworkTeamTableOffer", () => {
  test("returns undefined when no valid positive seat capacities exist", () => {
    expect(buildCoworkTeamTableOffer([])).toBeUndefined();
    expect(buildCoworkTeamTableOffer([0, -2])).toBeUndefined();
  });

  test("deduplicates, sorts seat counts, and computes the lowest first-hour price", () => {
    const offer24 = buildCoworkTeamTableOffer([4, 2, 4]);
    expect(offer24?.seatCounts).toEqual([2, 4]);
    expect(offer24?.minFirstHourAmount.value).toBe(16_000);

    const offer46 = buildCoworkTeamTableOffer([6, 4]);
    expect(offer46?.seatCounts).toEqual([4, 6]);
    expect(offer46?.minFirstHourAmount.value).toBe(32_000);
  });
});

describe("CoworkTeamTableCta", () => {
  test("renders pictographic seats, locale-formatted min base price, accessible seat label, and carries selected date", () => {
    const offer = buildCoworkTeamTableOffer([4, 2]);
    expect(offer).toBeDefined();
    if (!offer) return;

    const html = renderToStaticMarkup(
      <CoworkTeamTableCta
        locale="en-US"
        offer={offer}
        selectedDate="2026-12-01"
      />
    );

    const copy = copyMarkup(offer, "en-US");
    expect(html).toContain(copy.heading);
    expect(html).toContain(`>${markupOf(seatList([2, 4], "en-US"))}<`);
    expect(html).toContain(seatsLabelMarkup([2, 4], "en-US"));
    expect(html).toContain(copy.fromPrice);
    expect(html).toContain('href="/en-US/reservation/table?date=2026-12-01"');
    expect(html).toContain(copy.action);
    expect(html).not.toContain("<label");
    expect(html).toContain('<rect x="2" y="7" width="20" height="3.5" rx="1"');
    expect(html).toContain('<path d="M6 2l1.5 11"');
    expect(html).toContain('<path d="M7.5 13v10"');
    expect(html).toContain('<path d="M17 13v10"');
    expect(html).toContain('<path d="M7.5 18h9.5"');
    expect(html).toContain('stroke-width="1.65"');
    expect(html).toContain('stroke-width="2"');
    expect(html).toContain(
      "mr-1 inline-block size-3.5 align-baseline text-burned-orange sm:size-[15px]"
    );
    expect(html).toContain(
      "text-sm font-semibold leading-tight text-navy-blue"
    );
    expect(html).toContain(
      "flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs font-medium leading-tight text-navy-blue/75"
    );
    expect(html).toContain("h-8 w-8 shrink-0 text-burned-orange sm:h-9 sm:w-9");
  });

  test("labels 1-seat, 3-seat, and Czech seat lists and omits the date query param", () => {
    const singleOffer = buildCoworkTeamTableOffer([4]);
    const twoOffer = buildCoworkTeamTableOffer([2, 4]);
    const threeOffer = buildCoworkTeamTableOffer([2, 4, 6]);
    expect(singleOffer).toBeDefined();
    expect(twoOffer).toBeDefined();
    expect(threeOffer).toBeDefined();
    if (!(singleOffer && twoOffer && threeOffer)) return;

    const singleHtml = renderToStaticMarkup(
      <CoworkTeamTableCta locale="en-US" offer={singleOffer} />
    );
    expect(singleHtml).toContain(">4<");
    expect(singleHtml).toContain(seatsLabelMarkup([4], "en-US"));

    const threeHtml = renderToStaticMarkup(
      <CoworkTeamTableCta locale="en-US" offer={threeOffer} />
    );
    expect(threeHtml).toContain(`>${markupOf(seatList([2, 4, 6], "en-US"))}<`);
    expect(threeHtml).toContain(seatsLabelMarkup([2, 4, 6], "en-US"));

    const csHtml = renderToStaticMarkup(
      <CoworkTeamTableCta locale="cs-CZ" offer={twoOffer} />
    );
    const csCopy = copyMarkup(twoOffer, "cs-CZ");
    expect(csHtml).toContain(csCopy.heading);
    expect(csHtml).toContain(`>${markupOf(seatList([2, 4], "cs-CZ"))}<`);
    expect(csHtml).toContain(seatsLabelMarkup([2, 4], "cs-CZ"));
    expect(csHtml).toContain(csCopy.fromPrice);
    expect(csHtml).toContain('href="/cs-CZ/reservation/table"');
    expect(csHtml).toContain(csCopy.action);
  });
});
