import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  buildCoworkTeamTableOffer,
  CoworkTeamTableCta,
} from "./cowork-team-table-cta";

describe("buildCoworkTeamTableOffer", () => {
  test("returns undefined when no valid positive seat capacities exist", () => {
    expect(buildCoworkTeamTableOffer([])).toBeUndefined();
    expect(buildCoworkTeamTableOffer([0, -2])).toBeUndefined();
  });

  test("deduplicates, sorts seat counts, and computes minimum base price dynamically", () => {
    const offer24 = buildCoworkTeamTableOffer([4, 2, 4]);
    expect(offer24?.seatCounts).toEqual([2, 4]);
    expect(offer24?.minBaseAmount.value).toBe(12_000);

    const offer46 = buildCoworkTeamTableOffer([6, 4]);
    expect(offer46?.seatCounts).toEqual([4, 6]);
    expect(offer46?.minBaseAmount.value).toBe(24_000);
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

    expect(html).toContain("Need a whole table?");
    expect(html).toContain(">2 or 4<");
    expect(html).toContain('class="sr-only">Seats: 2 or 4</span>');
    expect(html).toContain("from CZK\u00a0120");
    expect(html).toContain('href="/en-US/reservation/table?date=2026-12-01"');
    expect(html).toContain("Team Table");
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

  test("formats 1-seat and 3-seat disjunctive lists and Czech locale without date query param", () => {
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
    expect(singleHtml).toContain('class="sr-only">Seats: 4</span>');

    const threeHtml = renderToStaticMarkup(
      <CoworkTeamTableCta locale="en-US" offer={threeOffer} />
    );
    expect(threeHtml).toContain(">2, 4, or 6<");
    expect(threeHtml).toContain('class="sr-only">Seats: 2, 4, or 6</span>');

    const csHtml = renderToStaticMarkup(
      <CoworkTeamTableCta locale="cs-CZ" offer={twoOffer} />
    );
    expect(csHtml).toContain("Potřebuješ celý stůl?");
    expect(csHtml).toContain(">2 nebo 4<");
    expect(csHtml).toContain('class="sr-only">Počet míst: 2 nebo 4</span>');
    expect(csHtml).toContain("od 120\u00a0Kč");
    expect(csHtml).toContain('href="/cs-CZ/reservation/table"');
    expect(csHtml).toContain("Týmový stůl");
  });
});
