import { describe, expect, test } from "bun:test";
import { formatDisjunctiveList } from "@deskohub/i18n";
import {
  entryPackOffers,
  entryPackSizes,
  unlimitedPassDays,
} from "@deskohub/workspace-domain/features/passes/pass-offer";
import { getOvernightStayTimes } from "@deskohub/workspace-domain/features/reservation/cowork-stay";
import {
  getWorkspaceProductByTier,
  workspaceProductWorkstationAddonPrice,
} from "@/features/checkout/product-catalog";
import { locales, m } from "@/features/i18n";
import { isPublicPagePathname } from "@/features/public-pages/public-pages";
import {
  faqAnswerLinkPaths,
  getFaqGroups,
  getFaqQuestions,
} from "./faq-entries";

const facts = {
  occupancy: { averageReservationsPerDay: 1.2, coworkSeatCapacity: 28 },
  officesOffered: false,
  overnightStaysOffered: true,
  passesOffered: true,
};

describe.each(locales)("getFaqGroups in %s", (locale) => {
  const groups = getFaqGroups(locale, facts);
  const entries = groups.flatMap((group) => group.entries);

  test("groups between 15 and 25 questions under unique topics", () => {
    expect(groups.length).toBeGreaterThan(1);
    expect(new Set(groups.map(({ value }) => value)).size).toBe(groups.length);
    for (const group of groups) expect(group.entries.length).toBeGreaterThan(0);
    expect(entries.length).toBeGreaterThanOrEqual(15);
    expect(entries.length).toBeLessThanOrEqual(25);
    expect(new Set(entries.map(({ value }) => value)).size).toBe(
      entries.length
    );
  });

  test("links answers only through known tags", () => {
    const tags = entries.flatMap(({ answer }) =>
      [...answer.matchAll(/<(\w+)>.*?<\/\1>/g)].map(([, tag]) => tag)
    );

    expect(tags.length).toBeGreaterThan(0);
    for (const tag of tags)
      expect(Object.keys(faqAnswerLinkPaths)).toContain(tag);
    expect(
      entries.some(({ answer }) =>
        /[<>]/.test(answer.replace(/<(\w+)>.*?<\/\1>/g, ""))
      )
    ).toBe(false);
  });

  test("previews only questions the page answers", () => {
    for (const previewed of getFaqQuestions(locale)) {
      expect(entries).toContainEqual(expect.objectContaining(previewed));
    }
  });

  test("mentions overnight stays and passes only while each is released", () => {
    const answer = (
      value: string,
      released: Partial<Record<"overnightStaysOffered" | "passesOffered", true>>
    ) =>
      getFaqGroups(locale, {
        ...facts,
        overnightStaysOffered: false,
        passesOffered: false,
        ...released,
      })
        .flatMap((group) => group.entries)
        .find((entry) => entry.value === value)?.answer;
    const overnight = m.faqAnswerSeveralDaysOvernight(getOvernightStayTimes(), {
      locale,
    });
    const day = m.faqAnswerSeveralDays({}, { locale });
    const sales = m.faqAnswerSales({}, { locale });

    expect(answer("several-days", {})).toBe(day);
    expect(answer("several-days", { overnightStaysOffered: true })).toBe(
      `${day} ${overnight}`
    );
    const withPasses = answer("several-days", { passesOffered: true });
    expect(withPasses).toStartWith(`${day} `);
    expect(withPasses).not.toContain(overnight);
    expect(withPasses).toContain(
      formatDisjunctiveList(entryPackSizes.map(String), locale)
    );
    expect(withPasses).toContain(String(unlimitedPassDays));

    expect(answer("sales", { overnightStaysOffered: true })).toBe(sales);
    expect(answer("sales", { passesOffered: true })).toStartWith(`${sales} `);
  });

  test("leaves out the busyness question while last month's occupancy is unknown", () => {
    const withoutOccupancy = getFaqGroups(locale, {
      ...facts,
      occupancy: undefined,
    })
      .flatMap((group) => group.entries)
      .map(({ value }) => value);

    expect(entries.map(({ value }) => value)).toContain("busyness");
    expect(withoutOccupancy).not.toContain("busyness");
    expect(withoutOccupancy).toHaveLength(entries.length - 1);
  });
});

test("a day with any Entry pack costs less than the same desk's regular day", () => {
  const regularDay = {
    "open-space": getWorkspaceProductByTier("open-space").price.value,
    "reserved-desk": getWorkspaceProductByTier("reserved-desk").price.value,
    "reserved-desk-workstation":
      getWorkspaceProductByTier("reserved-desk").price.value +
      workspaceProductWorkstationAddonPrice.value,
  };

  for (const { product, price } of entryPackOffers) {
    expect(price.value / product.size).toBeLessThan(regularDay[product.tier]);
  }
});

test("links answers to public pages", () => {
  for (const path of Object.values(faqAnswerLinkPaths)) {
    expect(isPublicPagePathname(path)).toBe(true);
  }
});
