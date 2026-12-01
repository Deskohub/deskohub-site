import { describe, expect, test } from "bun:test";
import {
  getTableBaseAmount,
  getTableUsageAmount,
} from "@/features/checkout/table-product-catalog";
import {
  getTableFirstHourAmount,
  getTableFollowingHourAmount,
  getTableHourlyBreakdown,
  type TableHourlyBreakdown,
} from "./team-table-hourly-price";

const breakdownFor = (seats: number, durationMinutes: number) =>
  getTableHourlyBreakdown({
    baseAmount: getTableBaseAmount(seats),
    usageAmount: getTableUsageAmount(seats, durationMinutes),
    durationMinutes,
  });

const breakdownTotal = (breakdown: TableHourlyBreakdown) =>
  breakdown.kind === "under-hour"
    ? breakdown.amount.value
    : breakdown.firstHour.value + (breakdown.additional?.amount.value ?? 0);

describe("Team Table hourly prices", () => {
  test("prices the first hour as base plus one hour and each following hour as one hour", () => {
    expect(getTableFirstHourAmount(2).value).toBe(16_000);
    expect(getTableFollowingHourAmount(2).value).toBe(4_000);
    expect(getTableFirstHourAmount(4).value).toBe(32_000);
    expect(getTableFollowingHourAmount(4).value).toBe(8_000);
  });

  test("shows a one-hour booking as the first hour only", () => {
    expect(breakdownFor(4, 60)).toEqual({
      kind: "hourly",
      firstHour: getTableFirstHourAmount(4),
    });
  });

  test("splits a longer booking into the first hour and the additional time", () => {
    const breakdown = breakdownFor(4, 105);
    expect(breakdown).toEqual({
      kind: "hourly",
      firstHour: getTableFirstHourAmount(4),
      additional: {
        minutes: 45,
        amount: { ...getTableFirstHourAmount(4), value: 6_000 },
      },
    });
  });

  test("shows a booking under an hour as one line with its exact price", () => {
    expect(breakdownFor(4, 30)).toEqual({
      kind: "under-hour",
      minutes: 30,
      amount: { ...getTableFirstHourAmount(4), value: 28_000 },
    });
  });

  test("line amounts always sum to the quote", () => {
    for (const seats of [2, 4, 6, 8]) {
      for (let minutes = 15; minutes <= 17 * 60; minutes += 15) {
        expect(breakdownTotal(breakdownFor(seats, minutes))).toBe(
          getTableBaseAmount(seats).value +
            getTableUsageAmount(seats, minutes).value
        );
      }
    }
  });
});
