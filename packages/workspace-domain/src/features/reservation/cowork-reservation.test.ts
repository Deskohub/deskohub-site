import { describe, expect, test } from "bun:test";
import {
  getCoworkReservationDateIssues,
  getCoworkReservationStayIssues,
} from "./cowork-reservation";

describe("cowork reservation issues", () => {
  test("keeps an Open Space day bookable through the evening", () => {
    expect(
      getCoworkReservationDateIssues({
        entryTier: "open-space",
        date: "2026-01-05",
        now: Temporal.Instant.from("2026-01-05T22:30:00Z"),
      })
    ).toEqual([]);
  });

  test("reports an overnight stay outside Open Space and Reserved Desk", () => {
    expect(
      getCoworkReservationStayIssues({ entryTier: "basic", stay: "overnight" })
    ).toEqual([{ path: ["stay"], code: "overnight-stay-unavailable" }]);
    for (const entryTier of ["open-space", "reserved-desk"] as const) {
      expect(
        getCoworkReservationStayIssues({ entryTier, stay: "overnight" })
      ).toEqual([]);
    }
  });
});
