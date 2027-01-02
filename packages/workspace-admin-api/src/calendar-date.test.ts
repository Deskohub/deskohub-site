import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import { administrationCalendarDate } from "./calendar-date";

const decode = Schema.decodeUnknownSync(administrationCalendarDate);

describe("administrationCalendarDate", () => {
  test("accepts valid canonical calendar dates", () => {
    expect(decode("2026-08-10")).toBe("2026-08-10");
    expect(decode("2028-02-29")).toBe("2028-02-29");
  });

  test.each([
    "yesterday",
    "10.01.2027",
    "2026-02-30",
    "2026-8-10",
    "2026-08-10T10:00",
    "",
  ])("rejects %j with a message naming YYYY-MM-DD", (input) => {
    let error: unknown;
    try {
      decode(input);
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) return;
    expect(error.message).toContain("YYYY-MM-DD");
    expect(error.message).not.toContain("<filter>");
  });
});
