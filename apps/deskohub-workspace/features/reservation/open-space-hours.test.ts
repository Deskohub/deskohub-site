import { describe, expect, test } from "bun:test";
import {
  getOpenSpaceServiceDay,
  holdsOpenSpaceDay,
  isOpenSpaceDayCutoffReached,
} from "./open-space-hours";

test("uses the full Prague service date when the daily cutoff is absent", () => {
  const serviceDate = Temporal.PlainDate.from("2026-03-29");

  for (const hours of [{}, { openSpaceUsableUntil: null }]) {
    expect(getOpenSpaceServiceDay(serviceDate, hours)).toEqual({
      startsAt: "2026-03-29T00:00",
      endsAt: "2026-03-30T00:00",
    });
    expect(
      isOpenSpaceDayCutoffReached(
        serviceDate.toString(),
        Temporal.Instant.from("2026-03-29T20:00:00Z"),
        hours
      )
    ).toBe(false);
  }
});

test("honors the exact configured Prague-local minute", () => {
  const date = Temporal.PlainDate.from("2026-03-29");
  const hours = { openSpaceUsableUntil: "16:30" };

  expect(getOpenSpaceServiceDay(date, hours).endsAt).toBe("2026-03-29T16:30");
  expect(
    isOpenSpaceDayCutoffReached(
      date.toString(),
      Temporal.Instant.from("2026-03-29T14:29:59.999999Z"),
      hours
    )
  ).toBe(false);
  expect(
    isOpenSpaceDayCutoffReached(
      date.toString(),
      Temporal.Instant.from("2026-03-29T14:30Z"),
      hours
    )
  ).toBe(true);
});

describe("holdsOpenSpaceDay", () => {
  const at = (iso: string) => Temporal.Instant.from(iso);
  // 2026-12-03 Prague is UTC+1.
  const day = {
    startsAt: at("2026-12-02T23:00:00Z"),
    endsAt: at("2026-12-03T23:00:00Z"),
  };

  test("holds the same day and a 00:00-17:00 day booked before 24/7", () => {
    expect(holdsOpenSpaceDay(day, day)).toBe(true);
    expect(
      holdsOpenSpaceDay(day, {
        startsAt: day.startsAt,
        endsAt: at("2026-12-03T16:00:00Z"),
      })
    ).toBe(true);
  });

  test("rejects other bounds and legacy bounds for a non-day interval", () => {
    expect(
      holdsOpenSpaceDay(day, {
        startsAt: day.startsAt,
        endsAt: at("2026-12-03T15:00:00Z"),
      })
    ).toBe(false);
    expect(
      holdsOpenSpaceDay(
        {
          startsAt: at("2026-12-03T11:00:00Z"),
          endsAt: at("2026-12-04T11:00:00Z"),
        },
        { startsAt: day.startsAt, endsAt: at("2026-12-03T16:00:00Z") }
      )
    ).toBe(false);
  });
});
