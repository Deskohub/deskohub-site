import { describe, expect, test } from "bun:test";
import { formatHoursAndMinutes } from "./duration";

const messages = {
  hours: (count: number) => `${count}h`,
  minutes: (count: number) => `${count}m`,
};

describe("formatHoursAndMinutes", () => {
  test.each([
    [15, "15m"],
    [30, "30m"],
    [45, "45m"],
    [60, "1h"],
    [75, "1h 15m"],
    [90, "1h 30m"],
    [120, "2h"],
    [300, "5h"],
  ])("formats %i minutes as %s", (totalMinutes, expected) => {
    expect(formatHoursAndMinutes(totalMinutes, messages)).toBe(expected);
  });
});
