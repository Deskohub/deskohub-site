import { beforeEach, describe, expect, mock, test } from "bun:test";
import { Effect } from "effect";
import { locales } from "@/features/i18n";
import { languageNames } from "@/features/i18n/language-labels";
import { MeetingRoomReleaseGate } from "@/features/meeting-room/backend/meeting-room-release-gate";
import { OfficeReleaseGate } from "@/features/office/backend/office-release-gate";

const isMeetingRoomPageEnabled = mock();
const isOfficePageEnabled = mock();
const isTeamTablePageEnabled = mock();
const isCustomerSignedIn = mock();
const isCurrentAccountAdministrator = mock();
const updateLocalePreference = mock();

mock.module(
  "@/features/public-pages/backend/team-table-public-release.server",
  () => ({ isTeamTablePageEnabled })
);

mock.module("@/features/account/actions", () => ({
  updateLocalePreference,
}));

mock.module("@/features/account/server/customer-session.server", () => ({
  isCustomerSignedIn,
}));

mock.module(
  "@/features/administrators/server/current-account-administrator.server",
  () => ({ isCurrentAccountAdministrator })
);

mock.module(
  "@/features/meeting-room/backend/meeting-room-release-gate.server",
  () => ({
    isMeetingRoomPageEnabled,
    MeetingRoomReleaseGateRequest: MeetingRoomReleaseGate.fromEvaluation(
      Effect.promise(() => isMeetingRoomPageEnabled())
    ),
  })
);
const officeFeatureFlag = await import(
  "@/features/office/backend/office-release-gate.server"
);
mock.module("@/features/office/backend/office-release-gate.server", () => ({
  ...officeFeatureFlag,
  isOfficePageEnabled,
  OfficeReleaseGateRequest: OfficeReleaseGate.fromEvaluation(
    Effect.promise(() => isOfficePageEnabled())
  ),
}));

describe("getSiteHeaderConfig", () => {
  beforeEach(() => {
    isCustomerSignedIn.mockReset();
    isCurrentAccountAdministrator.mockReset();
    isMeetingRoomPageEnabled.mockReset();
    isOfficePageEnabled.mockReset();
    isTeamTablePageEnabled.mockReset();
    isCustomerSignedIn.mockResolvedValue(false);
    isCurrentAccountAdministrator.mockResolvedValue(false);
    isMeetingRoomPageEnabled.mockResolvedValue(false);
    isOfficePageEnabled.mockResolvedValue(false);
    isTeamTablePageEnabled.mockResolvedValue(false);
  });

  const flattenLinks = (
    links: Awaited<
      ReturnType<typeof import("./site-header-config").getSiteHeaderConfig>
    >["links"]
  ) => links.flatMap((link) => ("items" in link ? link.items : [link]));

  test("omits the Meeting Room item when its release flag is disabled", async () => {
    const { getSiteHeaderConfig } = await import("./site-header-config");
    isMeetingRoomPageEnabled.mockResolvedValue(false);
    const config = await getSiteHeaderConfig("cs-CZ");

    expect(flattenLinks(config.links)).not.toContainEqual(
      expect.objectContaining({
        id: "meetingRoom",
        href: "/cs-CZ/meeting-room",
      })
    );
    expect(config).not.toHaveProperty("disabledMenuItems");
  });

  test("links the coworking page inside the first Reserve group", async () => {
    const { getSiteHeaderConfig } = await import("./site-header-config");
    const config = await getSiteHeaderConfig("cs-CZ");

    expect(config.links[0]).toMatchObject({ id: "reserve" });
    expect(flattenLinks(config.links)).toContainEqual(
      expect.objectContaining({ id: "coworking", href: "/cs-CZ/coworking" })
    );
  });

  test("links Team Table only when its release flag is enabled", async () => {
    const { getSiteHeaderConfig } = await import("./site-header-config");
    const item = expect.objectContaining({
      id: "teamTable",
      href: "/cs-CZ/reservation/table",
    });

    expect(
      flattenLinks((await getSiteHeaderConfig("cs-CZ")).links)
    ).not.toContainEqual(item);
    isTeamTablePageEnabled.mockResolvedValue(true);
    expect(
      flattenLinks((await getSiteHeaderConfig("cs-CZ")).links)
    ).toContainEqual(item);
  });

  test("omits the Private Office link when its release flag is disabled", async () => {
    const { getSiteHeaderConfig } = await import("./site-header-config");
    const config = await getSiteHeaderConfig("cs-CZ");

    expect(flattenLinks(config.links)).not.toContainEqual(
      expect.objectContaining({ href: "/cs-CZ/reservation/office" })
    );
  });

  test("points a signed-in customer's account entry at the localized account page", async () => {
    const { getSiteHeaderConfig } = await import("./site-header-config");
    isCustomerSignedIn.mockResolvedValue(true);

    const en = await getSiteHeaderConfig("en-US");
    expect(await en.account.href).toBe("/en-US/account");
    expect(en.account.label).toBe("Account");

    const cs = await getSiteHeaderConfig("cs-CZ");
    expect(await cs.account.href).toBe("/cs-CZ/account");
    expect(cs.account.label).toBe("Účet");
    expect(isCustomerSignedIn).toHaveBeenCalledWith();
  });

  test("points an anonymous customer's account entry at the localized sign-in page", async () => {
    const { getSiteHeaderConfig } = await import("./site-header-config");

    const en = await getSiteHeaderConfig("en-US");
    expect(await en.account.href).toBe("/en-US/auth/sign-in");
    expect(en.account.signInHref).toBe("/en-US/auth/sign-in");

    const cs = await getSiteHeaderConfig("cs-CZ");
    expect(await cs.account.href).toBe("/cs-CZ/auth/sign-in");
    expect(cs.account.signInHref).toBe("/cs-CZ/auth/sign-in");
  });

  test("falls back to the sign-in page when the session check fails", async () => {
    const { getSiteHeaderConfig } = await import("./site-header-config");
    isCustomerSignedIn.mockRejectedValue(new Error("session unavailable"));

    const config = await getSiteHeaderConfig("en-US");

    expect(await config.account.href).toBe("/en-US/auth/sign-in");
  });

  test("shows a signed-in administrator the localized admin entry", async () => {
    const { getSiteHeaderConfig } = await import("./site-header-config");
    isCurrentAccountAdministrator.mockResolvedValue(true);

    const en = await getSiteHeaderConfig("en-US");
    expect(await en.administrator.visible).toBe(true);
    expect(en.administrator).toMatchObject({
      href: "/en-US/admin",
      label: "Admin",
    });

    const cs = await getSiteHeaderConfig("cs-CZ");
    expect(await cs.administrator.visible).toBe(true);
    expect(cs.administrator).toMatchObject({
      href: "/cs-CZ/admin",
      label: "Admin",
    });
  });

  test("hides the admin entry from a customer who is not an administrator", async () => {
    const { getSiteHeaderConfig } = await import("./site-header-config");
    isCustomerSignedIn.mockResolvedValue(true);

    const config = await getSiteHeaderConfig("en-US");

    expect(await config.administrator.visible).toBe(false);
  });

  test("hides the admin entry when the administrator check fails", async () => {
    const { getSiteHeaderConfig } = await import("./site-header-config");
    isCurrentAccountAdministrator.mockRejectedValue(
      new Error("synthetic failure")
    );

    const config = await getSiteHeaderConfig("en-US");

    expect(await config.administrator.visible).toBe(false);
  });

  test.each([...locales])(
    "names the current language in the %s language menu trigger label",
    async (locale) => {
      const { getSiteHeaderConfig } = await import("./site-header-config");

      const config = await getSiteHeaderConfig(locale);

      expect(config.languageMenuTriggerLabel).toContain(languageNames[locale]);
    }
  );
});
