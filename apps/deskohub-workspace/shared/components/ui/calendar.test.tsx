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

// 4 and 5 January 2099 are a Sunday and a Monday.
const sunday = new Date(2099, 0, 4, 12);
const monday = new Date(2099, 0, 5, 12);
// Czech, Slovak and Ukrainian decline a month beside a day, so these are the
// names a month has on its own.
const expected = {
  "cs-CZ": { month: "leden", weekStart: monday },
  "de-DE": { month: "januar", weekStart: monday },
  "en-US": { month: "january", weekStart: sunday },
  "hi-IN": { month: "जनवरी", weekStart: sunday },
  "sk-SK": { month: "január", weekStart: monday },
  "uk-UA": { month: "січень", weekStart: monday },
  "vi-VN": { month: "tháng một", weekStart: monday },
} satisfies Record<Locale, { month: string; weekStart: Date }>;
const locales = Object.keys(expected).filter(isLocale);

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
  test.each(locales)("%s names its month, weekdays and days", (locale) => {
    const view = renderCalendar(locale);
    const weekdayName = (date: Date) =>
      new Intl.DateTimeFormat(locale, { weekday: "long" })
        .format(date)
        .toLowerCase();

    const grid = view.getByRole("grid").getAttribute("aria-label") ?? "";
    expect(grid.toLowerCase()).toContain(expected[locale].month);

    const weekday = view.container.querySelector("thead th");
    expect(weekday?.getAttribute("aria-label")?.toLowerCase()).toBe(
      weekdayName(expected[locale].weekStart)
    );

    const day = view.container.querySelector('[data-day="2099-01-05"] button');
    expect(day?.getAttribute("aria-label")?.toLowerCase()).toContain(
      weekdayName(monday)
    );
  });

  test("each language has its own spoken month buttons", () => {
    const names = locales.map((locale) => spokenNames(locale).join("|"));
    expect(new Set(names).size).toBe(locales.length);
  });
});
