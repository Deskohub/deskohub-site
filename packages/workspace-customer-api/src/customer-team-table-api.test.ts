import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import { CustomerTeamTableOfferings } from "./customer-team-table-api";

type OfferingsBody = typeof CustomerTeamTableOfferings.Encoded;
type OfferingBody = OfferingsBody["offerings"][number];

const czk = (value: number) => ({ value, currency: "CZK", exponent: 2 });

const offering: OfferingBody = {
  product: { kind: "table", seats: 2, durationMinutes: 60 },
  name: "Team Table",
  price: czk(16_000),
  advertisedPrice: { price: czk(16_000), discount: czk(0) },
};

const offerings = (row: OfferingBody): OfferingsBody => ({
  advertisedOn: "2099-06-10",
  bookableDates: { earliest: "2099-06-10", latest: "2099-07-10" },
  offerings: [row],
});

const decode = Schema.decodeSync(CustomerTeamTableOfferings);
const encode = Schema.encodeSync(CustomerTeamTableOfferings);

describe("Team Table offerings in the customer contract", () => {
  test("decodes offerings without a following-hour price, as older servers send them", () => {
    expect(decode(offerings(offering)).offerings[0]).not.toHaveProperty(
      "followingHourPrice"
    );
  });

  test.each([0, 4_000])("round-trips an hourly charge of %i", (value) => {
    const followingHourPrice = czk(value);
    const body = offerings({ ...offering, followingHourPrice });
    const decoded = decode(body);
    expect(decoded.offerings[0]?.followingHourPrice).toEqual(
      followingHourPrice
    );
    expect(encode(decoded)).toEqual(body);
  });
});
