import { afterEach, describe, expect, mock, test } from "bun:test";

// The device's clock setting, which the preload leaves unsaid (undefined).
let deviceClock: boolean | undefined;
mock.module("../../i18n/device-clock", () => ({
  deviceHour12: () => deviceClock,
}));

const { availabilityNoticesMessage } = await import("./booking-family-copy");
const { formatPragueTime, formatShortPragueDate } = await import(
  "../ui/prague-date-format"
);

afterEach(() => {
  deviceClock = undefined;
});

const firstDay = { date: "2026-12-24", startsAt: "20:00", endsAt: "24:00" };
const lastDay = { date: "2026-12-25", startsAt: "00:00", endsAt: "12:00" };

describe("availabilityNoticesMessage", () => {
  test("has nothing to say without notices", () => {
    expect(availabilityNoticesMessage([], "en-US")).toBeUndefined();
  });

  test("writes a notice's Prague times and its summary", () => {
    const message = availabilityNoticesMessage(
      [{ ...lastDay, summary: "Synthetic closure" }],
      "cs-CZ"
    );
    expect(message).toContain(formatPragueTime("00:00", "cs-CZ"));
    expect(message).toContain(formatPragueTime("12:00", "cs-CZ"));
    expect(message).toContain("Synthetic closure");
  });

  test("ends a day at 24:00 on a 24-hour clock", () => {
    deviceClock = false;
    expect(availabilityNoticesMessage([firstDay], "en-US")).toContain("24:00");
  });

  test.each([
    { season: "winter", date: "2026-12-24", startsAt: "2026-12-24T19:00:00Z" },
    { season: "summer", date: "2026-07-01", startsAt: "2026-07-01T18:00:00Z" },
  ])(
    "reads $season instants as it reads times of day",
    ({ date, startsAt }) => {
      for (const clock of [false, true]) {
        deviceClock = clock;
        expect(
          availabilityNoticesMessage(
            [
              {
                date,
                startsAt,
                endsAt: new Date(
                  Date.parse(startsAt) + 4 * 3_600_000
                ).toISOString(),
              },
            ],
            "en-US"
          )
        ).toBe(
          availabilityNoticesMessage(
            [{ date, startsAt: "20:00", endsAt: "24:00" }],
            "en-US"
          )
        );
      }
    }
  );

  test("ends a day at the 12-hour clock's own midnight", () => {
    deviceClock = true;
    const message = availabilityNoticesMessage([firstDay], "en-US");
    expect(message).not.toContain("24:00");
    expect(message).toContain(formatPragueTime("00:00", "en-US"));
  });

  test("names each day only when the notices cover several", () => {
    const days = [firstDay, lastDay].map(({ date }) =>
      formatShortPragueDate(date, "en-US")
    );
    const both = availabilityNoticesMessage([firstDay, lastDay], "en-US");
    for (const day of days) expect(both).toContain(day);
    expect(availabilityNoticesMessage([firstDay], "en-US")).not.toContain(
      days[0]
    );
  });

  test.each(["", "9:00", "14:00:00", "25:00", "Tbad"])(
    "shows a notice without hours when a time reads %p, beside a readable one",
    (unreadable) => {
      const readable = availabilityNoticesMessage([lastDay], "en-US");
      for (const times of [
        { startsAt: unreadable, endsAt: "17:00" },
        { startsAt: "14:00", endsAt: unreadable },
      ]) {
        const bad = {
          date: lastDay.date,
          ...times,
          summary: "Synthetic closure",
        };
        const alone = availabilityNoticesMessage([bad], "en-US");
        expect(alone).toContain("Synthetic closure");
        expect(alone).not.toMatch(/\d/);
        expect(availabilityNoticesMessage([bad, lastDay], "en-US")).toBe(
          `${alone} ${readable}`
        );
      }
    }
  );
});
