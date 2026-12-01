import { describe, expect, test } from "bun:test";
import * as m from "@deskohub/i18n/paraglide/messages";
import { locales } from "@deskohub/i18n/paraglide/runtime";
import { getPublicOpeningHours } from "@deskohub/workspace-domain/features/checkout/public-offerings";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";

describe("getPublicOpeningHours", () => {
  const { openingHours } = workspaceSiteConstants;

  test("states the Open Space cut-off it is given", () => {
    for (const locale of locales) {
      expect(getPublicOpeningHours(locale)).toContain(
        openingHours.openSpaceUsableUntil
      );
      expect(
        getPublicOpeningHours(locale, {
          ...openingHours,
          openSpaceUsableUntil: "16:30",
        })
      ).toContain("16:30");
    }
  });

  test("omits a daily cutoff when Open Space is available around the clock", () => {
    const hours = {
      alwaysOpen: true,
      overnightStayChangeover: openingHours.overnightStayChangeover,
    };

    for (const locale of locales) {
      const alwaysOpen = m.publicOfferingAlwaysOpen({}, { locale });
      expect(getPublicOpeningHours(locale, hours)).toBe(alwaysOpen);
      expect(
        getPublicOpeningHours(locale, { ...hours, openSpaceUsableUntil: null })
      ).toBe(alwaysOpen);
    }
  });

  test("adds the always-open statement only while the space is always open", () => {
    for (const locale of locales) {
      const alwaysOpen = getPublicOpeningHours(locale, {
        ...openingHours,
        alwaysOpen: true,
      });
      const limited = getPublicOpeningHours(locale, {
        ...openingHours,
        alwaysOpen: false,
      });

      const statement = m.publicOfferingAlwaysOpen({}, { locale });

      expect(alwaysOpen).toContain(statement);
      expect(limited).not.toContain(statement);
      expect(alwaysOpen).toEndWith(limited);
      expect(getPublicOpeningHours(locale)).toBe(
        openingHours.alwaysOpen ? alwaysOpen : limited
      );
    }
  });
});
