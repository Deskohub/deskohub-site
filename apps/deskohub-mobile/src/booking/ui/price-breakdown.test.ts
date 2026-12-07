import { describe, expect, test } from "bun:test";
import type {
  CustomerCheckoutSummary,
  CustomerCheckoutSummaryItem,
} from "@deskohub/workspace-customer-api";
import { czk } from "../testing/sample-booking-catalog";
import {
  type PriceLine,
  priceBreakdown,
  priceLineAmount,
} from "./price-breakdown";
import {
  meetingRoomHour,
  meetingRoomHourEarlySetup,
  officeSixSeats,
  officeSixSeatsDiscounted,
  openSpaceWithCoffee,
  priceFixtures,
} from "./testing/price-fixtures";

const signedTotal = (lines: ReadonlyArray<PriceLine>) =>
  lines.reduce((sum, line) => sum + priceLineAmount(line).value, 0);

describe("priceBreakdown", () => {
  const tableSummary = (
    minutes: number,
    discount?: number,
    hourlyRate = 80
  ): CustomerCheckoutSummary => {
    const baseAmount = czk(hourlyRate === 0 ? 400 : 240);
    const usageAmount = czk((hourlyRate * minutes) / 60);
    const original = baseAmount.value + usageAmount.value;
    const total = { ...baseAmount, value: original - (discount ?? 0) * 100 };
    return {
      ...officeSixSeatsDiscounted.summary,
      total,
      sections: [
        {
          key: "order",
          total,
          items: [
            {
              key: `product:table:4:${minutes}`,
              amount: total,
              ...(discount !== undefined && {
                originalAmount: { ...total, value: original },
                discounts: [
                  {
                    amount: czk(discount),
                    discount: {
                      id: "table-sale",
                      label: "Sale",
                      adjustment: { kind: "percentage", basisPoints: 2000 },
                    },
                  },
                ],
              }),
              baseAmount,
              usageAmount,
            },
          ],
        },
      ],
    };
  };
  const tableLines = (summary: CustomerCheckoutSummary) => {
    const { lines, total } = priceBreakdown(summary);
    expect(signedTotal(lines)).toBe(total.value);
    return lines.map((line) => [
      line._tag === "Charge" ? line.subject : line._tag,
      priceLineAmount(line).value,
    ]);
  };

  test("shows a flat Team Table fee as one product line before discounts", () => {
    expect(tableLines(tableSummary(135, 80, 0))).toEqual([
      [{ _tag: "Product", product: "table:4:135" }, 40_000],
      ["Reduction", -8000],
    ]);
  });

  test("prices a Team Table booking under an hour as one line", () => {
    expect(tableLines(tableSummary(45))).toEqual([
      [{ _tag: "TeamTableShortBooking", minutes: 45 }, 30_000],
    ]);
  });

  test("prices a one-hour Team Table booking as its first hour", () => {
    expect(tableLines(tableSummary(60))).toEqual([
      [{ _tag: "TeamTableFirstHour" }, 32_000],
    ]);
  });

  test("splits a longer Team Table booking into the first hour and the time after it", () => {
    expect(tableLines(tableSummary(135))).toEqual([
      [{ _tag: "TeamTableFirstHour" }, 32_000],
      [{ _tag: "TeamTableAdditionalTime", minutes: 75 }, 10_000],
    ]);
  });

  test("keeps the Team Table sale after the fees", () => {
    expect(tableLines(tableSummary(75, 68))).toEqual([
      [{ _tag: "TeamTableFirstHour" }, 32_000],
      [{ _tag: "TeamTableAdditionalTime", minutes: 15 }, 2000],
      ["Reduction", -6800],
    ]);
  });

  test("shows a Team Table line whose key carries no duration as the product", () => {
    const summary = tableSummary(60);
    const [section] = summary.sections;
    const [item] = section?.items ?? [];
    if (section === undefined || item === undefined) throw new Error("No line");
    expect(
      tableLines({
        ...summary,
        sections: [{ ...section, items: [{ ...item, key: "product:table" }] }],
      })
    ).toEqual([[{ _tag: "Product", product: "table" }, 32_000]]);
  });

  test.each(["not-vat-payer", "vat-payer"] as const)(
    "keeps the response's %s VAT status for the total's tax note",
    (vatStatus) => {
      expect(
        priceBreakdown({ ...openSpaceWithCoffee.summary, vatStatus }).vatStatus
      ).toBe(vatStatus);
    }
  );

  test.each(Object.entries(priceFixtures))(
    "the %s lines add up to the response's total",
    (_, { summary }) => {
      const breakdown = priceBreakdown(summary);
      expect(breakdown.total).toEqual(summary.total);
      expect(signedTotal(breakdown.lines)).toBe(summary.total.value);
      for (const line of breakdown.lines) {
        expect(line.amount.currency).toBe(summary.total.currency);
        expect(line.amount.exponent).toBe(summary.total.exponent);
      }
    }
  );

  test("leaves the final total line out", () => {
    for (const { summary } of Object.values(priceFixtures)) {
      expect(
        priceBreakdown(summary).lines.map((line) => line.key)
      ).not.toContain("total:final");
    }
  });

  test("shows a discounted line before its discount, then each discount", () => {
    const { lines } = priceBreakdown(openSpaceWithCoffee.summary);
    expect(lines.map((line) => [line._tag, line.key])).toEqual([
      ["Charge", "product:cowork:open-space"],
      ["Reduction", "product:cowork:open-space:discount:calendar-sale-2026-11"],
      ["Charge", "addon:coffee"],
    ]);
    const [product, reduction] = lines;
    expect(product?.amount.value).toBe(29_000);
    expect(reduction).toMatchObject({
      discountId: "calendar-sale-2026-11",
      label: "Calendar discount",
      amount: { value: 5800 },
    });
    expect(priceLineAmount(reduction as PriceLine).value).toBe(-5800);
  });

  test("splits an office line into access and seats, each at its daily rate", () => {
    const { lines } = priceBreakdown(officeSixSeats.summary);
    expect(lines).toEqual([
      {
        _tag: "Charge",
        key: "product:office:6:3:access",
        subject: { _tag: "OfficeAccess", dayCount: 3, dailyRate: czk(530) },
        amount: { value: 159_000, exponent: 2, currency: "CZK" },
      },
      {
        _tag: "Charge",
        key: "product:office:6:3:seats",
        subject: {
          _tag: "OfficeSeats",
          seats: 6,
          dayCount: 3,
          dailySeatRate: czk(315),
        },
        amount: { value: 567_000, exponent: 2, currency: "CZK" },
      },
    ]);
  });

  const officeLineWith = (
    change: (item: CustomerCheckoutSummaryItem) => CustomerCheckoutSummaryItem
  ): CustomerCheckoutSummary => ({
    ...officeSixSeats.summary,
    sections: officeSixSeats.summary.sections.map((section) => ({
      ...section,
      items: section.items.map((item) =>
        item.key === "product:office:6:3" ? change(item) : item
      ),
    })),
  });

  test("shows the seats total the answer gives rather than multiplying a seat's price", () => {
    const { lines } = priceBreakdown(
      officeLineWith((item) => ({
        ...item,
        seatsAmount: { value: 500_000, exponent: 2, currency: "CZK" },
      }))
    );
    expect(lines.find((line) => line.key.endsWith(":seats"))?.amount).toEqual({
      value: 500_000,
      exponent: 2,
      currency: "CZK",
    });
  });

  test("keeps an office line whole when the answer has no seats total", () => {
    const { lines } = priceBreakdown(
      officeLineWith(({ seatsAmount: _seatsAmount, ...item }) => item)
    );
    expect(lines.map((line) => line.key)).toEqual(["product:office:6:3"]);
  });

  test("follows a discounted office's parts with its discount", () => {
    const { lines } = priceBreakdown(officeSixSeatsDiscounted.summary);
    expect(lines.map((line) => line.key)).toEqual([
      "product:office:6:3:access",
      "product:office:6:3:seats",
      "product:office:6:3:discount:office-week-10",
    ]);
  });
});

describe("priceBreakdown line subjects", () => {
  test.each([
    [
      { key: "product:cowork:open-space" },
      { _tag: "Product", product: "cowork:open-space" },
    ],
    [{ key: "addon:coffee" }, { _tag: "Coffee" }],
    [{ key: "addon:workstation" }, { _tag: "Workstation" }],
    [
      { key: "addon:workstation", monitorOption: "2x27-qhd" },
      { _tag: "Workstation", monitorOption: "2x27-qhd" },
    ],
    [{ key: "addon:parking" }, { _tag: "Other", key: "addon:parking" }],
  ] as const)("names a charge for %o", (item, subject) => {
    const amount = czk(100);
    const { lines } = priceBreakdown({
      total: amount,
      vatStatus: "not-vat-payer",
      sections: [{ key: "order", total: amount, items: [{ ...item, amount }] }],
    });
    expect(lines).toEqual([{ _tag: "Charge", key: item.key, subject, amount }]);
  });
});

describe("priceBreakdown detail", () => {
  test("gives each reduction its discount's adjustment", () => {
    const [product] = meetingRoomHour.summary.sections[0]?.items ?? [];
    const reductions = priceBreakdown(meetingRoomHour.summary).lines.flatMap(
      (line) => (line._tag === "Reduction" ? [line.adjustment] : [])
    );
    expect(reductions).toEqual(
      (product?.discounts ?? []).map(({ discount }) => discount.adjustment)
    );
  });

  test("lists a meeting room's early setup after the room's discounts, at the response's price", () => {
    const { lines } = priceBreakdown(meetingRoomHourEarlySetup.summary);
    expect(
      lines.map((line) =>
        line._tag === "Charge" ? line.subject._tag : line._tag
      )
    ).toEqual(["Product", "Reduction", "EarlySetup"]);
    expect(lines.at(-1)).toMatchObject({
      _tag: "Charge",
      subject: { _tag: "EarlySetup", startsAt: "2026-11-26T12:45:00Z" },
      amount: czk(0),
    });
  });

  test("lists no early setup the response doesn't give", () => {
    expect(
      priceBreakdown(meetingRoomHour.summary).lines.some(
        (line) => line._tag === "Charge" && line.subject._tag === "EarlySetup"
      )
    ).toBe(false);
  });

  test("leaves an office's rates out when the response has none", () => {
    const summary = {
      ...officeSixSeats.summary,
      sections: officeSixSeats.summary.sections.map((section) => ({
        ...section,
        items: section.items.map(
          ({ dailyAccessRate: _access, dailySeatRate: _seat, ...item }) => item
        ),
      })),
    };
    for (const line of priceBreakdown(summary).lines) {
      expect(line._tag === "Charge" && line.subject).not.toHaveProperty(
        "dailyRate"
      );
      expect(line._tag === "Charge" && line.subject).not.toHaveProperty(
        "dailySeatRate"
      );
    }
  });
});
