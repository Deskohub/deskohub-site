import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  accountSectionHref,
  accountSectionOrder,
} from "../account/account-gating";
import {
  accountRootHref,
  accountStackAnchor,
  accountTabOptions,
} from "../account/account-root";
import {
  onboardingBillingHref,
  onboardingHref,
} from "../account/onboarding/onboarding-routes";
import { screenPathPattern } from "../analytics/screen-path";
import {
  bookCheckoutHref,
  bookFamilyHref,
  bookProfileHref,
  paymentStatusHref,
  reservationsHref,
} from "../booking/booking-routes";
import { startTabHref } from "./start-tab";
import { appDir, resolves, routeFiles, screens } from "./testing/route-screens";

const layouts = () =>
  routeFiles()
    .filter((segments) => segments.at(-1) === "_layout")
    .map((segments) => segments.slice(0, -1).join("/"));

describe("app route tree", () => {
  test("groups keep every screen's URL", () => {
    const urls = screens().map(screenPathPattern).sort();
    expect(urls).toEqual(
      [
        "/",
        "/account",
        "/account-deleted",
        "/account/assistants",
        "/account/billing",
        "/account/danger",
        "/account/invoices",
        "/account/language",
        "/account/legal",
        "/account/passes",
        "/account/payment-methods",
        "/account/profile",
        "/account/referrals",
        "/account/security",
        "/auth/callback",
        "/book",
        "/book/checkout",
        "/book/cowork",
        "/book/meeting-room",
        "/book/office",
        "/book/profile",
        "/book/table",
        "/dev/booking-components",
        "/dev/design-system",
        "/dev/effect-smoke",
        "/dev/reservations",
        "/dev/reveal-benchmark",
        "/onboarding",
        "/onboarding/billing",
        "/onboarding/done",
        "/passes/access/[passId]",
        "/passes/entry-pack",
        "/passes/purchases/[orderId]",
        "/passes/unlimited",
        "/reservations",
        "/reservations/[orderId]",
        "/reservations/[orderId]/access",
        "/reservations/[orderId]/withdraw",
        "/sign-in",
        "/today",
      ].sort()
    );
  });

  test("the signed-in group and the tabs each have a layout file", () => {
    expect(layouts()).toContain("(account)");
    expect(layouts()).toContain("(account)/(tabs)");
  });

  test("a paid booking's status sits in the Reservations tab, outside the book stack its checkout lives in", () => {
    // Back from the status (paid, or paid again from its ticket) can only
    // reach the Reservations list: the checkout's stack is dismissed first.
    const matching = (path: string) =>
      screens()
        .map((segments) => segments.join("/"))
        .filter((screen) =>
          new RegExp(
            `^${screenPathPattern(screen.split("/")).replace(/\[[^\]/]+\]/g, "[^/]+")}$`
          ).test(path)
        );
    const status = paymentStatusHref("order-1").split("?")[0] ?? "";
    expect(matching(status)).toEqual([
      "(account)/(tabs)/reservations/[orderId]/index",
    ]);
    expect(matching(bookCheckoutHref)).toEqual(["(account)/book/checkout"]);
  });

  test("the Book tab holds only the choice of spaces; booking opens above the tabs", () => {
    const screensIn = (prefix: string) =>
      screens()
        .map((segments) => segments.join("/"))
        .filter((path) => path.startsWith(prefix));
    expect(screensIn("(account)/(tabs)/book/")).toEqual([
      "(account)/(tabs)/book/index",
    ]);
    expect(screensIn("(account)/book/").sort()).toEqual([
      "(account)/book/checkout",
      "(account)/book/cowork",
      "(account)/book/meeting-room",
      "(account)/book/office",
      "(account)/book/profile",
      "(account)/book/table",
    ]);
  });

  test("onboarding opens above the tabs, over the tab that asked for it", () => {
    const paths = screens().map((segments) => segments.join("/"));
    expect(
      paths.filter((path) => path.startsWith("(account)/onboarding/")).sort()
    ).toEqual([
      "(account)/onboarding/billing",
      "(account)/onboarding/done",
      "(account)/onboarding/index",
    ]);
    expect(layouts()).toContain("(account)/onboarding");
    expect(
      paths.filter(
        (path) =>
          path.startsWith("(account)/(tabs)/") && path.includes("complete")
      )
    ).toEqual([]);
  });

  test("onboarding's links and finish actions name a screen", () => {
    for (const href of [
      accountSectionHref.complete,
      onboardingHref,
      onboardingBillingHref,
      startTabHref.book,
      startTabHref.today,
    ]) {
      expect({ href, resolves: resolves(href) }).toEqual({
        href,
        resolves: true,
      });
    }
  });

  test("a reservation's access PIN opens above the tabs, under the same URL", () => {
    const paths = screens().map((segments) => segments.join("/"));
    expect(paths).toContain("(account)/reservations/[orderId]/access");
    expect(
      paths.filter((path) => path.startsWith("(account)/(tabs)/reservations/"))
    ).toEqual(
      expect.arrayContaining([
        "(account)/(tabs)/reservations/index",
        "(account)/(tabs)/reservations/[orderId]/index",
      ])
    );
    expect(
      paths.filter((path) => path.startsWith("(account)/(tabs)/reservations/"))
    ).not.toContain("(account)/(tabs)/reservations/[orderId]/access");
  });

  test("Back from an access PIN a link opened alone lands on the Reservations tab's list", () => {
    // The PIN stacks above the tabs, so a cold start from its link has
    // nothing behind it; its header's back fallback opens the list instead.
    const paths = screens().map((segments) => segments.join("/"));
    expect(
      paths.filter(
        (path) =>
          screenPathPattern(path.split("/")) === reservationsHref &&
          path.startsWith("(account)/")
      )
    ).toEqual(["(account)/(tabs)/reservations/index"]);
  });

  test("the start-tab redirect sits in the signed-in group, where the account's data is", () => {
    expect(screens().map((segments) => segments.join("/"))).toContain(
      "(account)/index"
    );
  });

  test("only the tab stacks sit inside the tabs", () => {
    // A hidden tab (`href: null`) that gains focus is redirected to the
    // initial tab, so screens outside the tab bar, such as booking a space
    // and its checkout, belong to the signed-in stack beside `(tabs)`.
    const tabs = readdirSync(join(appDir, "(account)", "(tabs)"), {
      withFileTypes: true,
    })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    expect(tabs).toEqual(["account", "book", "reservations"]);
  });

  test("app and web link paths match a screen's route pattern", () => {
    for (const link of [
      "deskohub://reservations/synthetic-order?after=payment",
      "deskohub://passes/purchases/synthetic-order?after=payment",
      "deskohub://account/legal",
      "deskohub://account/payment-methods?enrollment=dhcard123456789abc",
      "https://workspace.deskohub.cz/app/account/payment-methods?enrollment=dhcard123456789abc&cancelled=1",
      "https://workspace.deskohub.cz/app/reservations/synthetic-order?after=payment",
      "https://workspace.deskohub.cz/app/passes/purchases/synthetic-order?after=payment",
      "https://workspace.deskohub.cz/app/account/legal",
      "https://workspace.deskohub.cz/app/account",
      "/reservations/synthetic-order/access",
    ]) {
      expect({ link, resolves: resolves(link) }).toEqual({
        link,
        resolves: true,
      });
    }
    expect(resolves("deskohub://no-such-screen")).toBe(false);
  });

  test("booking's links name a screen", () => {
    for (const href of [
      "/book",
      bookFamilyHref("cowork"),
      bookFamilyHref("meeting-room"),
      bookFamilyHref("office", "quote_expired"),
      bookCheckoutHref,
      bookProfileHref,
      reservationsHref,
      paymentStatusHref("synthetic-order"),
    ]) {
      expect({ href, resolves: resolves(href) }).toEqual({
        href,
        resolves: true,
      });
    }
  });

  test("a linked Account section has the Account root behind it", () => {
    // The anchor names the Account tab's root screen, and the tab's stack
    // mounts with the tabs, so a link that arrives while the app runs pushes
    // onto that root instead of creating a stack without it (#1345).
    expect(screens().map((segments) => segments.join("/"))).toContain(
      `(account)/(tabs)/account/${accountStackAnchor}`
    );
    expect(screenPathPattern(["account", accountStackAnchor])).toBe(
      accountRootHref
    );
    expect(accountTabOptions.lazy).toBe(false);
    // The layouts take both from there.
    const layoutSource = (...segments: string[]) =>
      readFileSync(join(appDir, ...segments, "_layout.tsx"), "utf8");
    expect(layoutSource("(account)", "(tabs)", "account")).toMatch(
      /unstable_settings = \{ anchor: accountStackAnchor \}/
    );
    expect(layoutSource("(account)", "(tabs)")).toMatch(
      /name="account"\s+options=\{\{\s+\.\.\.accountTabOptions,/
    );
  });

  test("every Account section with a screen links to it", () => {
    for (const section of accountSectionOrder) {
      // Payment methods has no screen yet; its row only shows.
      if (section === "payment-methods") continue;
      const href = accountSectionHref[section];
      expect({ section, resolves: resolves(href) }).toEqual({
        section,
        resolves: true,
      });
    }
  });
});
