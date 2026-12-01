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

  test("carries the following-hour price both ways", () => {
    const body = offerings({ ...offering, followingHourPrice: czk(4000) });
    const decoded = decode(body);
    expect(decoded.offerings[0]?.followingHourPrice).toEqual(czk(4000));
    expect(encode(decoded)).toEqual(body);
  });
});
