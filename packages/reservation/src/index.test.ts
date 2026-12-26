import { describe, expect, test } from "bun:test";
import { getLocalTimeInTimezone } from "./index";

describe("getLocalTimeInTimezone", () => {
  test("converts an instant to the weekday and clock time of the time zone", () => {
    // Monday 2026-11-02 08:05 UTC is 09:05 in Prague (CET, UTC+1).
    expect(
      getLocalTimeInTimezone(new Date("2026-11-02T08:05:00Z"), "Europe/Prague")
    ).toEqual({ dayOfWeek: 1, hours: 9, minutes: 5, timeString: "09:05" });
  });

  test("moves to the next local day when the zone has passed midnight", () => {
    expect(
      getLocalTimeInTimezone(new Date("2026-03-28T23:00:00Z"), "Europe/Prague")
    ).toEqual({ dayOfWeek: 0, hours: 0, minutes: 0, timeString: "00:00" });
    expect(
      getLocalTimeInTimezone(new Date("2026-11-02T23:59:00Z"), "UTC")
    ).toEqual({ dayOfWeek: 1, hours: 23, minutes: 59, timeString: "23:59" });
  });

  test("skips the missing hour when daylight saving time starts", () => {
    const beforeGap = new Date("2026-03-29T00:30:00Z");
    const afterGap = new Date("2026-03-29T01:30:00Z");

    expect(getLocalTimeInTimezone(beforeGap, "Europe/Prague").timeString).toBe(
      "01:30"
    );
    expect(getLocalTimeInTimezone(afterGap, "Europe/Prague").timeString).toBe(
      "03:30"
    );
  });

  test("repeats the clock hour when daylight saving time ends", () => {
    const summerTime = new Date("2026-10-25T00:30:00Z");
    const winterTime = new Date("2026-10-25T01:30:00Z");

    expect(getLocalTimeInTimezone(summerTime, "Europe/Prague")).toEqual(
      getLocalTimeInTimezone(winterTime, "Europe/Prague")
    );
    expect(getLocalTimeInTimezone(winterTime, "Europe/Prague")).toEqual({
      dayOfWeek: 0,
      hours: 2,
      minutes: 30,
      timeString: "02:30",
    });
  });

  test("rejects an unknown time zone", () => {
    expect(() =>
      getLocalTimeInTimezone(new Date("2026-11-02T08:05:00Z"), "Mars/Olympus")
    ).toThrow(RangeError);
  });
});
