import { describe, expect, test } from "bun:test";
import { locales, m } from "@/features/i18n";
import { formatTeamTableDuration } from "./team-table-duration";

describe("formatTeamTableDuration", () => {
  for (const locale of locales) {
    const hours = (count: number) =>
      m.reservationTableDurationHours({ count }, { locale });
    const minutes = (count: number) =>
      m.reservationTableDurationMinutes({ count }, { locale });

    test(`spells whole hours without minutes in ${locale}`, () => {
      for (const count of [1, 2, 5]) {
        expect(formatTeamTableDuration(count * 60, locale)).toBe(hours(count));
      }
    });

    test(`spells a sub-hour length in minutes in ${locale}`, () => {
      for (const count of [15, 30, 45]) {
        expect(formatTeamTableDuration(count, locale)).toBe(minutes(count));
      }
    });

    test(`adds the minute remainder after the hours in ${locale}`, () => {
      expect(formatTeamTableDuration(75, locale)).toBe(
        `${hours(1)} ${minutes(15)}`
      );
      expect(formatTeamTableDuration(90, locale)).toBe(
        `${hours(1)} ${minutes(30)}`
      );
    });
  }
});
