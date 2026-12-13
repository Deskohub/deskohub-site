import { describe, expect, test } from "bun:test";
import type { CustomerReservationFamily } from "@deskohub/workspace-customer-api";
import { sampleOfferings } from "../testing/sample-booking-catalog";
import {
  spaceCardHref,
  spaceCardIncludesDate,
  spaceCards,
} from "./space-chooser";

const offerings = sampleOfferings("en-US", "2026-11-10").offerings;

const without = (...families: ReadonlyArray<CustomerReservationFamily>) =>
  offerings.filter(({ family }) => !families.includes(family));

describe("Find space products", () => {
  test("shows cowork tiers separately, followed by the other offered spaces", () => {
    expect(spaceCards(offerings).map(({ id }) => id)).toEqual([
      "open-space",
      "reserved-desk",
      "office",
      "meeting-room",
    ]);
  });

  test("uses the catalog's product names, benefits, dates and advertised prices", () => {
    const cards = spaceCards(offerings);
    const openSpace = offerings.find(
      (offering) =>
        offering.family === "cowork" && offering.tier === "open-space"
    );
    const reservedDesk = offerings.find(
      (offering) =>
        offering.family === "cowork" && offering.tier === "reserved-desk"
    );
    const office = offerings.find(({ family }) => family === "office");
    expect(cards.find(({ tier }) => tier === "open-space")).toMatchObject({
      name: openSpace?.name,
      description: openSpace?.description,
      offering: openSpace,
      dates: openSpace?.bookableDates,
    });
    expect(cards.find(({ tier }) => tier === "reserved-desk")).toMatchObject({
      name: reservedDesk?.name,
      description: reservedDesk?.description,
      offering: reservedDesk,
    });
    expect(cards.find(({ family }) => family === "office")).toMatchObject({
      name: office?.name,
      offering: office,
      unit: { kind: "day-one-seat" },
    });
  });

  test("omits products the catalog is not currently offering", () => {
    expect(
      spaceCards(without("office", "cowork")).map(({ family }) => family)
    ).toEqual(["meeting-room"]);
  });

  test("routes a cowork product with its tier and selected date", () => {
    const reservedDesk = spaceCards(offerings).find(
      ({ tier }) => tier === "reserved-desk"
    );
    if (!reservedDesk) throw new Error("Missing Reserved Desk");
    expect(spaceCardHref(reservedDesk, "2026-11-13")).toBe(
      "/book/cowork?date=2026-11-13&tier=reserved-desk"
    );
  });

  test("routes an office with the selected date", () => {
    const office = spaceCards(offerings).find(
      ({ family }) => family === "office"
    );
    if (!office) throw new Error("Missing office");
    expect(spaceCardHref(office, "2026-11-13")).toBe(
      "/book/office?date=2026-11-13"
    );
  });

  test("marks a product available only during the catalog window", () => {
    const card = spaceCards(offerings)[0];
    if (!card) throw new Error("Missing Open Space");
    expect(spaceCardIncludesDate(card, card.dates.earliest)).toBe(true);
    expect(spaceCardIncludesDate(card, card.dates.latest)).toBe(true);
    expect(
      spaceCardIncludesDate(card, "2025-01-01" as typeof card.dates.earliest)
    ).toBe(false);
  });
});
