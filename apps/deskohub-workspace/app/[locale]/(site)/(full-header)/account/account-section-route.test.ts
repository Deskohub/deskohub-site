import { beforeEach, describe, expect, mock, test } from "bun:test";
import { ok } from "node:assert/strict";
import { Schema } from "effect";
import { isValidElement, type ReactElement, Suspense } from "react";
import type { AccountPasses } from "@/features/account/account-passes.server";
import type { AccountUnlimitedPasses } from "@/features/account/account-unlimited-passes.server";
import { orderIdSchema } from "@/features/order";
import {
  renderComponentElement,
  requireElement,
} from "@/shared/testing/route-element.test-utils";

const events: string[] = [];
const notFound = mock(() => {
  throw new Error("NEXT_NOT_FOUND");
});
const areSavedPaymentMethodsEnabled = mock(async () => false);
const arePasskeysEnabled = mock(() => Promise.resolve(true));
const areReferralsEnabled = mock(() => Promise.resolve(true));
const isCoworkPassesPageOpenAfterConnection = mock(() => Promise.resolve(true));
const connection = mock(() => Promise.resolve());
const getRequestPathname = mock(() =>
  Promise.resolve<string | undefined>("/en-US/account")
);
const loadCustomerAccountPage = mock(() =>
  Promise.resolve<{
    kind: "unavailable" | "unauthenticated" | "completion-required" | "linked";
  }>({
    kind: "unavailable",
  })
);
const loadCustomerAccountPasses = mock((_locale: string) =>
  Promise.resolve<AccountPasses>({ held: [], boughtForOthers: [] })
);
const loadCustomerAccountUnlimitedPasses = mock((_locale: string) =>
  Promise.resolve<AccountUnlimitedPasses>([])
);
const loadCustomerInvoiceHistory = mock((_locale: string) =>
  Promise.resolve({ kind: "empty" as const })
);
const AccountPage = mock(() => null);
const AccountContentLoading = mock(() => null);

const nextNavigation = await import("next/navigation");
mock.module("next/navigation", () => ({
  ...nextNavigation,
  notFound,
  unstable_rethrow: () => undefined,
}));
const nextServer = await import("next/server");
mock.module("next/server", () => ({ ...nextServer, connection }));
mock.module("@/features/i18n/server/request-locale", () => ({
  getRequestLocale: async () => "en-US",
  runWithRequestLocale: async (work: (locale: "en-US") => unknown) =>
    work("en-US"),
}));
mock.module("@/features/account/server/customer-session.server", () => ({
  isCustomerSignedIn: async () => true,
}));
mock.module("@/features/account/server/account-release-gates.server", () => ({
  arePasskeysEnabled,
  areSavedPaymentMethodsEnabled,
}));
mock.module("@/features/referrals/referral-release-gate.server", () => ({
  areReferralsEnabled,
}));
mock.module(
  "@/features/passes/backend/cowork-passes-release-gate.server",
  () => ({
    isCoworkPassesPageOpenAfterConnection,
  })
);
mock.module("@/shared/backend/utils/request-pathname", () => ({
  getRequestPathname,
}));
mock.module("@/features/account/page-data.server", () => ({
  loadCustomerAccountPage,
}));
mock.module("@/features/account/account-passes.server", () => ({
  loadCustomerAccountPasses,
}));
mock.module("@/features/account/account-unlimited-passes.server", () => ({
  loadCustomerAccountUnlimitedPasses,
}));
mock.module("@/features/account/invoice-history.server", () => ({
  loadCustomerInvoiceHistory,
}));
mock.module("@/features/account/components/account-page", () => ({
  AccountPage,
}));
mock.module("@/features/account/components/account-layout-shell", () => ({
  AccountLayoutShell: () => null,
}));
mock.module("@/features/account/components/account-unlimited-pass", () => ({
  AccountUnlimitedRenewalUnavailable: () => null,
}));
mock.module("@/features/mobile-distribution/install-bar", () => ({
  InstallBar: () => null,
}));
mock.module("@/features/mobile-distribution/install-launch-redirect", () => ({
  InstallLaunchRedirect: () => null,
}));
mock.module("@/shared/components/page-navigation-boundary", () => ({
  PageNavigationBoundary: () => null,
}));
mock.module("@/features/account/components/account-loading", () => ({
  AccountContentLoading,
  AccountLoading: () => null,
}));
const i18n = await import("@/features/i18n");
mock.module("@/features/i18n", () => ({
  ...i18n,
  m: {
    accountMetadataDescription: () => "synthetic-description",
    accountSectionMetadataTitle: ({ section }: { readonly section: string }) =>
      `${section} | synthetic-title`,
  },
}));

const messages = await import("@deskohub/i18n/paraglide/messages");
mock.module("@deskohub/i18n/paraglide/messages", () => ({
  ...messages,
  accountSectionBilling: () => "synthetic-billing",
}));

const { AccountSectionPathCheck, AccountSections, getAccountSectionMetadata } =
  await import("@/features/account/components/account-section-route");
const { default: AccountLayout } = await import(
  "@/app/[locale]/(site)/(full-header)/account/layout"
);
const { AccountSignInRedirect } = await import(
  "@/features/account/components/account-sign-in-redirect"
);

const isProps = Schema.is(Schema.Record(Schema.String, Schema.Unknown));

const renderSuspended = (boundary: ReactElement) => {
  ok(boundary.type === Suspense && isProps(boundary.props));
  const { children, fallback } = boundary.props;
  ok(isValidElement(children));
  return {
    fallback,
    content: async () => {
      const output = await renderComponentElement(children);
      return output === null ? null : requireElement<unknown>(output);
    },
  };
};

const renderSections = () =>
  renderSuspended(AccountSections({ locale: "en-US" }));

const renderPathCheck = (section: string) =>
  renderSuspended(
    AccountSectionPathCheck({ section: Promise.resolve(section) })
  );

const loadPageData = async (
  page: ReactElement | null,
  name: "loadInvoiceHistory" | "loadPasses"
) => {
  ok(page?.type === AccountPage && isProps(page.props));
  const { props } = page;
  const load = props[name];
  ok(load instanceof Function);
  await load();
};

describe("customer account route boundary", () => {
  beforeEach(() => {
    events.length = 0;
    notFound.mockReset();
    notFound.mockImplementation(() => {
      throw new Error("NEXT_NOT_FOUND");
    });
    arePasskeysEnabled.mockReset();
    arePasskeysEnabled.mockImplementation(async () => {
      events.push("passkeys");
      return true;
    });
    areReferralsEnabled.mockReset();
    areReferralsEnabled.mockImplementation(async () => {
      events.push("referrals");
      return true;
    });
    isCoworkPassesPageOpenAfterConnection.mockReset();
    isCoworkPassesPageOpenAfterConnection.mockImplementation(async () => {
      events.push("passes");
      return true;
    });
    connection.mockReset();
    connection.mockImplementation(async () => {
      events.push("connection");
    });
    getRequestPathname.mockReset();
    getRequestPathname.mockImplementation(async () => {
      events.push("pathname");
      return "/en-US/account";
    });
    loadCustomerAccountPage.mockClear();
    loadCustomerAccountPage.mockImplementation(async () => {
      events.push("load");
      return { kind: "unavailable" as const };
    });
    loadCustomerAccountPasses.mockReset();
    loadCustomerAccountPasses.mockImplementation(async () => ({
      held: [],
      boughtForOthers: [],
    }));
    loadCustomerAccountUnlimitedPasses.mockReset();
    loadCustomerAccountUnlimitedPasses.mockImplementation(async () => []);
    AccountPage.mockClear();
  });

  test("loads private account data after connection", async () => {
    const { content, fallback } = renderSections();

    expect(fallback).toMatchObject({
      type: AccountContentLoading,
      props: { locale: "en-US" },
    });
    expect(events).toEqual([]);

    const output = await content();

    expect(events).toEqual([
      "connection",
      "pathname",
      "passkeys",
      "referrals",
      "passes",
      "load",
    ]);
    expect(loadCustomerAccountPage).toHaveBeenCalledWith();
    expect(output).toMatchObject({
      type: AccountPage,
      props: { locale: "en-US", state: { kind: "unavailable" } },
    });
  });

  test.each([false, true])(
    "provides a linked account with a card loader only when released=%s",
    async (enabled) => {
      loadCustomerAccountPage.mockResolvedValueOnce({ kind: "linked" });
      areSavedPaymentMethodsEnabled.mockResolvedValueOnce(enabled);
      const page = await renderSections().content();
      ok(page?.type === AccountPage && isProps(page.props));
      if (enabled) expect(page.props.loadSavedCards).toBeInstanceOf(Function);
      else expect(page.props.loadSavedCards).toBeUndefined();
    }
  );

  test("lets the page start loading the invoice history in its locale", async () => {
    const output = await renderSections().content();
    loadCustomerInvoiceHistory.mockClear();

    await loadPageData(output, "loadInvoiceHistory");

    expect(loadCustomerInvoiceHistory).toHaveBeenCalledWith("en-US");
  });

  test("lets the released Passes section load in its locale after rendering", async () => {
    loadCustomerAccountPage.mockImplementation(async () => ({
      kind: "completion-required",
    }));
    getRequestPathname.mockImplementation(async () => "/en-US/account/passes");
    const output = await renderSections().content();

    expect(loadCustomerAccountPasses).not.toHaveBeenCalled();
    await loadPageData(output, "loadPasses");
    expect(loadCustomerAccountPasses).toHaveBeenCalledWith("en-US");
  });

  test.each([
    "/en-US/account/",
    "/en-US/account/security",
    "/en-US/account/referrals",
    "/en-US/account/danger",
  ])("loads the account page at %s", async (pathname) => {
    getRequestPathname.mockImplementation(async () => pathname);

    expect(await renderSections().content()).toMatchObject({
      type: AccountPage,
    });
  });

  // A signed-out visitor's account page redirects to sign-in, so the check
  // must settle before the account loads.
  test.each([
    ["an unknown section", "/en-US/account/unknown"],
    ["a section in another case", "/en-US/account/Profile"],
    ["a nested path", "/en-US/account/profile/extra"],
    ["another locale's account", "/cs-CZ/account/profile"],
    ["a request the proxy did not hand on", undefined],
  ])(
    "returns not found for %s without loading the account",
    async (_, pathname) => {
      getRequestPathname.mockImplementation(async () => pathname);

      await expect(renderSections().content()).rejects.toThrow(
        "NEXT_NOT_FOUND"
      );
      expect(loadCustomerAccountPage).not.toHaveBeenCalled();
      expect(AccountPage).not.toHaveBeenCalled();
    }
  );

  test.each([
    ["referrals", areReferralsEnabled],
    ["security", arePasskeysEnabled],
  ] as const)(
    "returns not found for the withheld %s section without loading the account",
    async (section, flag) => {
      getRequestPathname.mockImplementation(
        async () => `/en-US/account/${section}`
      );
      flag.mockImplementation(async () => false);

      await expect(renderSections().content()).rejects.toThrow(
        "NEXT_NOT_FOUND"
      );
      expect(loadCustomerAccountPage).not.toHaveBeenCalled();
    }
  );

  test("keeps Passes and renewal cancellation available to a subscriber with purchases closed", async () => {
    isCoworkPassesPageOpenAfterConnection.mockImplementation(async () => false);
    getRequestPathname.mockImplementation(async () => "/en-US/account/passes");
    loadCustomerAccountPage.mockImplementation(async () => ({
      kind: "completion-required",
    }));
    loadCustomerAccountUnlimitedPasses.mockImplementation(async () => [
      {
        orderId: orderIdSchema.make(crypto.randomUUID()),
        tier: "Open Space",
        boughtForYou: false,
        period: "Nov 1 to Nov 30, 2026",
        seating: { kind: "shared" },
        status: "upcoming",
        startsOn: "Nov 1, 2026",
        autoRenewal: {
          status: "pending",
          amount: "CZK 3,490",
          nextRenewalOn: "Dec 1, 2026",
        },
      },
    ]);

    const output = await renderSections().content();
    expect(output).toMatchObject({
      type: AccountPage,
      props: {
        passPurchasesEnabled: false,
        loadPasses: expect.any(Function),
        unlimitedPasses: [
          expect.objectContaining({
            autoRenewal: expect.objectContaining({ status: "pending" }),
          }),
        ],
      },
    });
    expect(await renderPathCheck("passes").content()).toBeNull();

    const layout = await AccountLayout({ children: null, modal: null });
    const shell = await renderSuspended(layout).content();
    expect(shell).toHaveProperty("props.children.0.props.passesEnabled", true);
  });

  test("retains the Passes destination when a signed-out subscriber follows a link", async () => {
    isCoworkPassesPageOpenAfterConnection.mockImplementation(async () => false);
    getRequestPathname.mockImplementation(async () => "/en-US/account/passes");
    loadCustomerAccountPage.mockImplementation(async () => ({
      kind: "unauthenticated",
    }));
    expect(await renderPathCheck("passes").content()).toBeNull();
    expect(await renderSections().content()).toMatchObject({
      type: AccountSignInRedirect,
      props: { returnTo: "/en-US/account/passes" },
    });
  });

  test("withholds Passes while purchases are closed for an account with no passes", async () => {
    isCoworkPassesPageOpenAfterConnection.mockImplementation(async () => false);
    getRequestPathname.mockImplementation(async () => "/en-US/account/passes");
    loadCustomerAccountPage.mockImplementation(async () => ({
      kind: "completion-required",
    }));
    await expect(renderSections().content()).rejects.toThrow("NEXT_NOT_FOUND");
    await expect(renderPathCheck("passes").content()).rejects.toThrow(
      "NEXT_NOT_FOUND"
    );
  });

  test("leaves a released section's path to the sections' account page", async () => {
    const { content, fallback } = renderPathCheck("security");

    expect(fallback).toBeNull();
    expect(await content()).toBeNull();
    expect(events).toEqual(["connection", "passkeys", "referrals", "passes"]);
    expect(loadCustomerAccountPage).not.toHaveBeenCalled();
  });

  test.each([
    "unknown",
    "Profile",
    "deleted",
    // Legal & Privacy is its own page; this route never renders it.
    "legal",
  ])("returns not found for the %s segment", async (section) => {
    await expect(renderPathCheck(section).content()).rejects.toThrow(
      "NEXT_NOT_FOUND"
    );
    expect(events).toEqual(["connection"]);
  });

  test.each([
    ["referrals", areReferralsEnabled, "referrals"],
    ["security", arePasskeysEnabled, "passkeys"],
  ] as const)(
    "returns not found for the withheld %s section",
    async (section, flag, event) => {
      flag.mockImplementation(async () => {
        events.push(event);
        return false;
      });

      await expect(renderPathCheck(section).content()).rejects.toThrow(
        "NEXT_NOT_FOUND"
      );
    }
  );

  test("titles a section's page with the section's label", () => {
    expect(getAccountSectionMetadata("en-US", "billing")).toEqual({
      title: "synthetic-billing | synthetic-title",
      description: "synthetic-description",
      robots: { index: false, follow: false },
    });
    expect(() => getAccountSectionMetadata("en-US", "unknown")).toThrow(
      "NEXT_NOT_FOUND"
    );
    expect(() => getAccountSectionMetadata("en-US", "legal")).toThrow(
      "NEXT_NOT_FOUND"
    );
  });
});
