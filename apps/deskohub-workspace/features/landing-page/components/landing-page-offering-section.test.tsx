import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import { prerender } from "react-dom/static";
import { advertisedCatalogOfferings } from "@/features/checkout/public-offerings.test-utils";
import type { GlobalRelease } from "@/features/feature-flags/backend/global-release";
import { type Locale, locales, m } from "@/features/i18n";
import type { PriceList } from "@/features/pricing/backend/price-list.server";
import {
  getFamilyStartingPrice,
  getStartingPriceLines,
  getTeamTableStartingPrice,
} from "@/features/pricing/starting-price";
import {
  getCoworkReservationPath,
  getMeetingRoomReservationPath,
  getReservationStartPath,
} from "@/features/reservation/routes";
import { currencyCZK } from "@/shared/money/currencies";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";

const nextServer = await import("next/server");

mock.module("server-only", () => ({}));
mock.module("next/server", () => ({
  ...nextServer,
  connection: () => Promise.resolve(),
}));

const releasedFlags: Array<string> = [];
let passesRelease: GlobalRelease = "off";
const isCoworkPassesPageOpenAfterConnection = mock(async () => false);
mock.module("@/features/feature-flags/backend/global-release.server", () => ({
  loadGlobalRelease: async (flag: string) => {
    releasedFlags.push(flag);
    return passesRelease;
  },
}));
mock.module(
  "@/features/passes/backend/cowork-passes-release-gate.server",
  () => ({ isCoworkPassesPageOpenAfterConnection })
);

const isMeetingRoomPageEnabled = mock();
const isOfficePageEnabled = mock();
const isTeamTablePageEnabled = mock();
mock.module(
  "@/features/public-pages/backend/team-table-public-release.server",
  () => ({ isTeamTablePageEnabled })
);

const meetingRoomPageReleaseGate = await import(
  "@/features/meeting-room/backend/meeting-room-release-gate.server"
);
mock.module(
  "@/features/meeting-room/backend/meeting-room-release-gate.server",
  () => ({ ...meetingRoomPageReleaseGate, isMeetingRoomPageEnabled })
);
const officeReleaseGate = await import(
  "@/features/office/backend/office-release-gate.server"
);
mock.module("@/features/office/backend/office-release-gate.server", () => ({
  ...officeReleaseGate,
  isOfficePageEnabled,
}));

let priceList: (locale: Locale) => PriceList = () => emptyPriceList;
const emptyPriceList: PriceList = {
  catalog: { offerings: [], complete: true },
  tables: { prices: [], complete: true },
};
mock.module("@/features/pricing/backend/price-list.server", () => ({
  loadSharedPriceList: async (locale: Locale) => ({
    ...priceList(locale),
    variesByVisitor: false,
  }),
}));

const { LandingPageOfferingSection } = await import(
  "./landing-page-offering-section"
);

const renderSection = async (
  locale: (typeof locales)[number],
  flags: {
    readonly meetingRoomPage: boolean;
    readonly officePage: boolean;
    readonly teamTablePage?: boolean;
  }
) => {
  isMeetingRoomPageEnabled.mockResolvedValue(flags.meetingRoomPage);
  isOfficePageEnabled.mockResolvedValue(flags.officePage);
  isTeamTablePageEnabled.mockResolvedValue(flags.teamTablePage ?? false);
  const { prelude } = await prerender(
    await LandingPageOfferingSection({ locale })
  );
  const container = document.createElement("div");
  container.innerHTML = await new Response(prelude).text();
  return container;
};

/** Links that carry the pass product marks. */
const passLinks = (container: HTMLElement) =>
  Array.from(container.querySelectorAll("a"))
    .filter((link) => link.querySelector('[aria-hidden="true"] svg'))
    .map((link) => link.getAttribute("href"));

const hrefs = (container: HTMLElement) =>
  Array.from(container.querySelectorAll("a"), (link) =>
    link.getAttribute("href")
  );

test("links the localized Team Table booking page only while released", async () => {
  const closed = { meetingRoomPage: false, officePage: false };
  const route = "/en-US/reservation/table";

  expect(hrefs(await renderSection("en-US", closed))).not.toContain(route);
  const open = await renderSection("en-US", { ...closed, teamTablePage: true });
  expect(hrefs(open)).toContain(route);
  expect(open.textContent).toContain("Book a Team Table");
});

beforeAll(registerWorkspaceComponentTestEnv);
afterAll(unregisterWorkspaceComponentTestEnv);

describe.each(locales)("LandingPageOfferingSection in %s", (locale) => {
  beforeEach(() => {
    isMeetingRoomPageEnabled.mockReset();
    isOfficePageEnabled.mockReset();
    releasedFlags.length = 0;
    passesRelease = "off";
    priceList = () => emptyPriceList;
    isCoworkPassesPageOpenAfterConnection.mockReset();
    isCoworkPassesPageOpenAfterConnection.mockResolvedValue(false);
  });

  test("links each offer to its booking or detail page", async () => {
    const container = await renderSection(locale, {
      meetingRoomPage: true,
      officePage: true,
    });

    expect(hrefs(container)).toEqual([
      `/${locale}/pricing`,
      getCoworkReservationPath(locale),
      `/${locale}/coworking`,
      getMeetingRoomReservationPath(locale),
      `/${locale}/meeting-room`,
      `/${locale}/reservation/office`,
      `/${locale}/ttrpg-room`,
      `/${locale}/contact`,
    ]);
  });

  test("leaves out the meeting room page link while that page is off", async () => {
    const container = await renderSection(locale, {
      meetingRoomPage: false,
      officePage: true,
    });

    expect(hrefs(container)).not.toContain(`/${locale}/meeting-room`);
    expect(hrefs(container)).toContain(getMeetingRoomReservationPath(locale));
  });

  test("starts each offer with its price and sale from the price list", async () => {
    const offerings = advertisedCatalogOfferings({
      discountValue: 5_000,
      locale,
      office: {},
    });
    const tables = [{ seats: 4, base: currencyCZK(40_000) }];
    priceList = () => ({
      catalog: { offerings, complete: true },
      tables: { prices: tables, complete: true },
    });
    const container = await renderSection(locale, {
      meetingRoomPage: true,
      officePage: true,
      teamTablePage: true,
    });
    const prices = Array.from(container.querySelectorAll("h3"), (title) =>
      Array.from(
        title.parentElement?.querySelectorAll("p") ?? [],
        (line) => line.textContent
      )
    );
    const family = (kind: "cowork" | "meeting-room" | "office") =>
      getStartingPriceLines(getFamilyStartingPrice(offerings, kind, locale));

    expect(prices).toEqual([
      [...family("cowork")],
      [...getStartingPriceLines(getTeamTableStartingPrice(tables, locale))],
      [...family("meeting-room")],
      [...family("office")],
      [...family("meeting-room")],
    ]);
  });

  test("still shows and links every offer when no price could be read", async () => {
    const container = await renderSection(locale, {
      meetingRoomPage: true,
      officePage: true,
      teamTablePage: true,
    });

    expect(container.querySelectorAll("h3")).toHaveLength(5);
    expect(container.textContent).not.toContain("CZK");
    expect(hrefs(container)).toContain(getCoworkReservationPath(locale));
  });

  test("mentions private offices only while the office page is off", async () => {
    const offices = m.landingOfferingOffices({}, { locale });
    const withOfficePage = await renderSection(locale, {
      meetingRoomPage: true,
      officePage: true,
    });
    const withoutOfficePage = await renderSection(locale, {
      meetingRoomPage: true,
      officePage: false,
    });

    const bookingPath = getReservationStartPath(locale, "office");
    expect(hrefs(withOfficePage)).toContain(bookingPath);
    expect(hrefs(withoutOfficePage)).not.toContain(bookingPath);
    expect(withOfficePage.textContent).not.toContain(offices);
    expect(withoutOfficePage.textContent).toContain(offices);
  });

  test("links packs and passes to Pricing while cowork passes are released", async () => {
    passesRelease = "on";
    const container = await renderSection(locale, {
      meetingRoomPage: true,
      officePage: true,
    });

    expect(passLinks(container)).toEqual([`/${locale}/pricing`]);
    expect(hrefs(container)).toContain(`/${locale}/coworking`);
    expect(releasedFlags).toEqual(["cowork_passes"]);
  });

  test("leaves out the packs and passes link while cowork passes are off", async () => {
    const container = await renderSection(locale, {
      meetingRoomPage: true,
      officePage: true,
    });

    expect(passLinks(container)).toEqual([]);
    expect(isCoworkPassesPageOpenAfterConnection).not.toHaveBeenCalled();
  });
});

describe("LandingPageOfferingSection while the cowork passes release varies", () => {
  test("follows the visitor's cowork passes gate", async () => {
    passesRelease = "undecided";
    const flags = { meetingRoomPage: true, officePage: true };
    isCoworkPassesPageOpenAfterConnection.mockResolvedValue(false);
    const closed = await renderSection("en-US", flags);
    isCoworkPassesPageOpenAfterConnection.mockResolvedValue(true);
    const open = await renderSection("en-US", flags);

    expect(passLinks(closed)).toEqual([]);
    expect(passLinks(open)).toEqual(["/en-US/pricing"]);
  });
});
