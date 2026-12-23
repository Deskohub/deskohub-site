import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { isLocale, type Locale } from "@deskohub/i18n/paraglide/runtime";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";

registerWorkspaceComponentTestEnv();
// @testing-library/react must load after the DOM registration.
const { cleanup, render } = await import("@testing-library/react");
const { Calendar, getCalendarLocale } = await import("./calendar");

afterEach(cleanup);
afterAll(unregisterWorkspaceComponentTestEnv);

// 5 January 2099 is a Monday.
const monday = new Date(2099, 0, 5, 12);
// Czech, Slovak and Ukrainian decline a month beside a day, so these are the
// names a month has on its own.
const monthNames = {
  "cs-CZ": "leden",
  "de-DE": "januar",
  "en-US": "january",
  "hi-IN": "जनवरी",
  "sk-SK": "január",
  "uk-UA": "січень",
  "vi-VN": "tháng một",
} satisfies Record<Locale, string>;
const locales = Object.keys(monthNames).filter(isLocale);

const renderCalendar = (locale: Locale) =>
  render(
    <Calendar
      defaultMonth={monday}
      locale={getCalendarLocale(locale)}
      mode="single"
    />
  );

const spokenNames = (locale: Locale) => {
  const view = renderCalendar(locale);
  const names = [...view.container.querySelectorAll("nav button")].map(
    (button) => button.getAttribute("aria-label")
  );
  view.unmount();
  return names;
};

describe("Calendar in the page's language", () => {
  test.each(locales)(
    "%s names its month and days and starts the week on Monday",
    (locale) => {
      const view = renderCalendar(locale);
      const weekdayName = (date: Date) =>
        new Intl.DateTimeFormat(locale, { weekday: "long" })
          .format(date)
          .toLowerCase();

      const grid = view.getByRole("grid").getAttribute("aria-label") ?? "";
      expect(grid.toLowerCase()).toContain(monthNames[locale]);

      const weekday = view.container.querySelector("thead th");
      expect(weekday?.getAttribute("aria-label")?.toLowerCase()).toBe(
        weekdayName(monday)
      );

      const day = view.container.querySelector(
        '[data-day="2099-01-05"] button'
      );
      expect(day?.getAttribute("aria-label")?.toLowerCase()).toContain(
        weekdayName(monday)
      );
    }
  );

  test("each language has its own spoken month buttons", () => {
    const names = locales.map((locale) => spokenNames(locale).join("|"));
    expect(new Set(names).size).toBe(locales.length);
  });
});
