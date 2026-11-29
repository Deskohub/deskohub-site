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
    expect(html).toContain(">2, 4<");
    expect(html).toContain('class="sr-only">Seats: 2, 4</span>');
    expect(html).toContain("from CZK\u00a0120");
    expect(html).toContain('href="/en-US/reservation/table?date=2026-12-01"');
    expect(html).toContain("Team Table");
    expect(html).not.toContain("<label");
    expect(html).toContain('<rect x="2" y="7" width="20" height="3.5" rx="1"');
    expect(html).toContain('<path d="M6 3l1.5 10"');
    expect(html).toContain("h-6 w-6 shrink-0 text-burned-orange sm:h-7 sm:w-7");
  });

  test("omits date query param when no date is selected and formats Czech locale", () => {
    const offer = buildCoworkTeamTableOffer([2, 4]);
    expect(offer).toBeDefined();
    if (!offer) return;

    const html = renderToStaticMarkup(
      <CoworkTeamTableCta locale="cs-CZ" offer={offer} />
    );

    expect(html).toContain("Potřebuješ celý stůl?");
    expect(html).toContain('class="sr-only">Počet míst: 2, 4</span>');
    expect(html).toContain("od 120\u00a0Kč");
    expect(html).toContain('href="/cs-CZ/reservation/table"');
    expect(html).toContain("Týmový stůl");
  });
});
