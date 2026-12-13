import { expect, mock, spyOn, test } from "bun:test";
import type { CustomerReservationHistory } from "@deskohub/workspace-customer-api";
import { RegistryContext } from "@effect/atom-react";
import { DateTime, Schema } from "effect";
import type { AtomRegistry } from "effect/reactivity";
import {
  reservationsCacheName,
  SavedReservations,
} from "../account/reservations/reservations-cache";
import {
  reservationHistoryAtom,
  savedReservationsAtom,
} from "../account/reservations/reservations-list-state";
import { bookingOfferingsAtom } from "../booking/data/booking-queries";
import { accountStorageKey } from "../customer-api/account-scoped-storage";
import { accountAtom } from "../customer-api/customer-data-runtime";
import {
  makeFakeCustomerData,
  settle,
} from "../customer-api/testing/customer-data-test-registry";
import {
  FakeWorkspace,
  fakeWorkspaceOrigin,
} from "../customer-api/testing/fake-workspace";
import { sampleLaterMeetingRoom } from "../customer-api/testing/sample-fixtures";
import { withSampleHistory } from "../customer-api/testing/sample-history";
import { AppLocaleProvider } from "../i18n/locale-context";
import { m } from "../i18n/messages";
import { expoRouterStandIn } from "../testing/expo-router-stand-in";
import { findAll, hostTree, textOf } from "../ui/testing/element-tree";

mock.module("expo-router", () => expoRouterStandIn());
const { ToastProvider } = await import("../ui/toast");
const { TodayScreen } = await import("./today-screen");

const { ReservationsListScreen } = await import(
  "../account/reservations/reservations-list-screen"
);

function renderScreen(
  registry: AtomRegistry.AtomRegistry,
  screen = <TodayScreen />
) {
  const { error } = console;
  const warnings = spyOn(console, "error").mockImplementation((...args) => {
    if (!/incorrect casing|does not recognize the/.test(String(args[0])))
      error(...args);
  });
  try {
    return hostTree(screen, (node) => (
      <RegistryContext.Provider value={registry}>
        <AppLocaleProvider locale="en-US">
          <ToastProvider>{node}</ToastProvider>
        </AppLocaleProvider>
      </RegistryContext.Provider>
    ));
  } finally {
    warnings.mockRestore();
  }
}

test.each([
  ["whole-day", m.today_visit_details],
  ["pending", m.booking_checkout_show_status],
  ["empty", m.navigation_reserve],
] as const)(
  "Today offers the next action for %s history",
  async (kind, label) => {
    const workspace = FakeWorkspace.forKind("linked");
    withSampleHistory(workspace, kind);
    const { registry } = makeFakeCustomerData("linked", workspace);
    const release = registry.mount(accountAtom);
    const releaseHistory = registry.mount(reservationHistoryAtom);
    try {
      await settle(registry, accountAtom);
      await settle(registry, reservationHistoryAtom);
      await settle(registry, bookingOfferingsAtom("en-US"));
      const hosts = renderScreen(registry);
      expect(
        findAll(hosts, "Text").some(
          (node) =>
            textOf(node) ===
            m.booking_browse_cowork_heading({}, { locale: "en-US" })
        )
      ).toBe(kind === "empty");
      const action = label({}, { locale: "en-US" });
      expect(
        findAll(hosts, "Text").some((node) => textOf(node) === action)
      ).toBe(true);
    } finally {
      releaseHistory();
      release();
      registry.dispose();
    }
  }
);

test.each([
  ["own", true],
  ["booked-by", true],
  ["booked-for", false],
  ["review-account", false],
  ["saved", false],
] as const)(
  "Today and My bookings check door access for %s history",
  async (scenario, eligible) => {
    const kind = scenario === "review-account" ? "review-account" : "linked";
    const data = FakeWorkspace.forKind(kind).data;
    const row = sampleLaterMeetingRoom(new Date());
    const history: CustomerReservationHistory = {
      current: [
        {
          ...row,
          ...(scenario === "review-account" && {
            reviewSandbox: true as const,
          }),
          ...(scenario === "booked-for" && {
            party: { kind: "booked-for" as const, customerName: null },
          }),
          ...(scenario === "booked-by" && {
            party: { kind: "booked-by" as const, authorName: null },
          }),
        },
      ],
      past: [],
      unavailable: [],
    };
    const workspace = new FakeWorkspace({
      ...data,
      history,
      invited: { current: [], past: [] },
    });
    const { registry, device } = makeFakeCustomerData(kind, workspace);
    if (scenario === "saved") {
      device.storage.set(
        accountStorageKey(reservationsCacheName, {
          apiOrigin: fakeWorkspaceOrigin,
          accountId: data.accountId,
        }),
        Schema.encodeSync(Schema.fromJsonString(SavedReservations))({
          savedAt: DateTime.nowUnsafe(),
          history,
        })
      );
      workspace.fail("listReservations", "service-unavailable");
    }
    const release = registry.mount(accountAtom);
    const releaseSaved = registry.mount(savedReservationsAtom);
    const releaseHistory = registry.mount(reservationHistoryAtom);
    try {
      await settle(registry, accountAtom);
      await settle(registry, savedReservationsAtom);
      await settle(registry, reservationHistoryAtom);
      const hosts = renderScreen(registry);
      const labels = findAll(hosts, "Text").map(textOf);
      const language = { locale: "en-US" } as const;
      expect(labels.includes(m.today_visit_details({}, language))).toBe(true);
      expect(labels.includes(m.reservationShowPinCode({}, language))).toBe(
        eligible
      );
      const bookings = renderScreen(registry, <ReservationsListScreen />);
      expect(
        findAll(bookings, "Text").some(
          (node) => textOf(node) === m.reservationShowPinCode({}, language)
        )
      ).toBe(eligible);
    } finally {
      releaseHistory();
      releaseSaved();
      release();
      registry.dispose();
    }
  }
);

test("Today reserves the visit and booking actions while account data loads", () => {
  const { registry } = makeFakeCustomerData(
    "linked",
    FakeWorkspace.forKind("linked")
  );
  try {
    const hosts = renderScreen(registry);
    const placeholders = findAll(hosts, "View").filter(
      ({ props }) => props.role === "progressbar" && props["aria-busy"]
    );
    expect(placeholders.length).toBeGreaterThanOrEqual(2);
    for (const placeholder of placeholders) {
      expect(findAll(placeholder, "Animated.View").length).toBeGreaterThan(0);
      expect(findAll(placeholder, "Pressable")).toHaveLength(0);
    }
  } finally {
    registry.dispose();
  }
});
