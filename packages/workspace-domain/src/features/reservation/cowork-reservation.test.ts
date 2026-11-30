import { describe, expect, test } from "bun:test";
import {
  getCoworkReservationDateIssues,
  getCoworkReservationStayIssues,
} from "./cowork-reservation";

const afterCutoff = () => Temporal.Instant.from("2026-01-05T16:30:00Z");
const beforeCutoff = () => Temporal.Instant.from("2026-01-05T15:30:00Z");

describe("cowork reservation issues", () => {
  test("reports an ended Open Space day with its closing time", () => {
    expect(
      getCoworkReservationDateIssues({
        entryTier: "open-space",
        date: "2026-01-05",
        now: afterCutoff(),
      })
    ).toEqual([
      { path: ["date"], code: "open-space-day-ended", until: "17:00" },
    ]);
  });

  test("accepts an Open Space day before its closing time", () => {
    expect(
      getCoworkReservationDateIssues({
        entryTier: "open-space",
        date: "2026-01-05",
        now: beforeCutoff(),
      })
    ).toEqual([]);
  });

  test("reports an overnight stay outside Reserved Desk", () => {
    expect(
      getCoworkReservationStayIssues({ entryTier: "basic", stay: "overnight" })
    ).toEqual([{ path: ["stay"], code: "overnight-stay-unavailable" }]);
    expect(
      getCoworkReservationStayIssues({
        entryTier: "reserved-desk",
        stay: "overnight",
      })
    ).toEqual([]);
  });
});
