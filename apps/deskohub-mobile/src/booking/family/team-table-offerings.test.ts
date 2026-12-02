import { describe, expect, test } from "bun:test";
import { m } from "../../i18n/messages";
import { formatMoney } from "../../i18n/money-format";
import { czk } from "../testing/sample-booking-catalog";
import {
  teamTableFollowingHourPrice,
  teamTableRateLines,
} from "./team-table-offerings";

const offering = {
  product: { kind: "table" as const, seats: 2, durationMinutes: 60 },
  name: "Team Table",
  price: czk(160),
  advertisedPrice: { price: czk(160), discount: czk(0) },
};

describe("teamTableFollowingHourPrice", () => {
  test("uses the server's following-hour price", () => {
    expect(
      teamTableFollowingHourPrice({
        ...offering,
        followingHourPrice: czk(55),
      })
    ).toEqual(czk(55));
  });

  test("derives it from the one-hour price when an older server omits it", () => {
    expect(teamTableFollowingHourPrice(offering)).toEqual(czk(40));
  });
});

describe("teamTableRateLines", () => {
  test("shows only the reservation price when the following-hour rate is zero", () => {
    const locale = "en-US";
    expect(
      teamTableRateLines(
        { ...offering, price: czk(200), followingHourPrice: czk(0) },
        locale
      )
    ).toEqual({
      primary: m.booking_team_table_reservation_rate(
        { price: formatMoney(czk(200), locale) },
        { locale }
      ),
    });
  });

  test("names the first-hour price and the following-hour price", () => {
    const locale = "en-US";
    expect(
      teamTableRateLines({ ...offering, followingHourPrice: czk(40) }, locale)
    ).toEqual({
      primary: m.booking_team_table_first_hour_rate(
        { price: formatMoney(czk(160), locale) },
        { locale }
      ),
      followingHour: m.booking_team_table_following_hour_rate(
        { price: formatMoney(czk(40), locale) },
        { locale }
      ),
    });
  });
});
