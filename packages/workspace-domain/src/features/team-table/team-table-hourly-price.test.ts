import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import { currencyCZK } from "../../shared/money/currencies";
import { tableReservationQuoteItemSchema } from "../checkout/reservation-quote-schema";
import {
  getTableBaseAmount,
  getTableUsageAmount,
} from "../checkout/table-product-catalog";
import {
  getTableFirstHourAmount,
  getTableFollowingHourAmount,
  getTableHourlyBreakdown,
} from "./team-table-hourly-price";

const historicalBreakdownFor = (seats: number, durationMinutes: number) =>
  getTableHourlyBreakdown({
    baseAmount: currencyCZK(6_000 * seats),
    usageAmount: currencyCZK(500 * seats * (durationMinutes / 15)),
    durationMinutes,
  });

describe("Team Table hourly prices", () => {
  test("charges 100 CZK per seat for a booking with zero additional hourly cost", () => {
    expect(getTableFirstHourAmount(2).value).toBe(20_000);
    expect(getTableFollowingHourAmount(2).value).toBe(0);
    expect(getTableFirstHourAmount(4).value).toBe(40_000);
    expect(getTableFollowingHourAmount(4).value).toBe(0);
  });

  test("shows a one-hour booking as the first hour only", () => {
    expect(historicalBreakdownFor(4, 60)).toEqual({
      kind: "hourly",
      firstHour: currencyCZK(32_000),
    });
  });

  test("splits a longer booking into the first hour and the additional time", () => {
    const breakdown = historicalBreakdownFor(4, 105);
    expect(breakdown).toEqual({
      kind: "hourly",
      firstHour: currencyCZK(32_000),
      additional: {
        minutes: 45,
        amount: currencyCZK(6_000),
      },
    });
  });

  test("shows a booking under an hour as one line with its exact price", () => {
    expect(historicalBreakdownFor(4, 30)).toEqual({
      kind: "under-hour",
      minutes: 30,
      amount: currencyCZK(28_000),
    });
  });

  test("decodes current zero usage and historical paid usage", () => {
    const decode = Schema.decodeSync(tableReservationQuoteItemSchema);
    for (const amount of [getTableUsageAmount(4, 105), currencyCZK(14_000)]) {
      const item = {
        type: "table-usage" as const,
        durationMinutes: 105,
        amount,
      };
      expect(decode(item)).toEqual(item);
    }
    expect(getTableBaseAmount(4)).toEqual(currencyCZK(40_000));
  });
});
