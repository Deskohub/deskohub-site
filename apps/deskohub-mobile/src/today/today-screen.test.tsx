import { expect, mock, spyOn, test } from "bun:test";
import {
  type CustomerReservationHistory,
  CustomerServiceUnavailable,
} from "@deskohub/workspace-customer-api";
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
import { teamTableBookingHref } from "../booking/booking-preselection";
import {
  bookingAvailabilityAtom,
  bookingOfferingsAtom,
  teamTableOfferingsAtom,
} from "../booking/data/booking-queries";
import { bookingClockAtom } from "../booking/family/booking-clock";
import { coworkDayQuery } from "../booking/selection/cowork-selection";
import { addDays, pragueToday } from "../booking/selection/prague-date";
import { fakeBooking } from "../booking/testing/fake-booking-api";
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

const push = mock((_href: unknown) => undefined);
let params: Record<string, string> = {};
mock.module("expo-router", () =>
  expoRouterStandIn({
    useLocalSearchParams: () => params,
    useRouter: () => ({ push }),
  })
);
const { SpaceChooserScreen, TodaySpaces } = await import(
  "../booking/family/space-chooser-screen"
);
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

test("Find space forwards each incoming date to the desk, including a replacement date", async () => {
  const { registry } = makeFakeCustomerData("linked");
  const today = pragueToday(registry.get(bookingClockAtom));
  const release = registry.mount(accountAtom);
  try {
    await settle(registry, accountAtom);
    await settle(registry, bookingOfferingsAtom("en-US"));
    for (const date of [addDays(today, 2), addDays(today, 4)]) {
      params = { date };
      const links = findAll(
        renderScreen(registry, <SpaceChooserScreen />),
        "Pressable"
      );
      const desk = links.find(
        ({ props }) =>
          props.role === "link" &&
          String(props.accessibilityLabel).startsWith("Open Space,")
      );
      if (typeof desk?.props.onPress !== "function")
        throw new Error("Missing desk action");
      desk.props.onPress();
      expect(push).toHaveBeenLastCalledWith(
        `/book/cowork?date=${date}&tier=open-space`
      );
    }
  } finally {
    params = {};
    release();
    registry.dispose();
  }
});

test("Today shows the desk description until availability confirms it is sold out", async () => {
  const workspace = FakeWorkspace.forKind("linked");
  const { registry } = makeFakeCustomerData("linked", workspace);
  const today = pragueToday(registry.get(bookingClockAtom));
  fakeBooking(workspace).unavailableTiers.set(today, ["reserved-desk"]);
  const availability = bookingAvailabilityAtom({
    query: coworkDayQuery({ tier: "reserved-desk", stay: "day" })(today),
  });
  const desk = () =>
    findAll(
      renderScreen(registry, <TodaySpaces today={today} />),
      "Pressable"
    ).find(({ props }) =>
      String(props.accessibilityLabel).startsWith("Reserved Desk,")
    );
  try {
    await settle(registry, bookingOfferingsAtom("en-US"));
    const pending = desk();
    expect(findAll(pending, "Animated.View")).toHaveLength(0);
    const hiddenText = (card: typeof pending) =>
      findAll(card, "View")
        .filter(({ props }) => props["aria-hidden"])
        .flatMap((view) => findAll(view, "Text").map(textOf));
    expect(hiddenText(pending)).toEqual([
      expect.stringContaining("Fully booked"),
    ]);
    expect(pending?.props.accessibilityLabel).not.toContain("Fully booked");
    await settle(registry, availability);
    const loaded = desk();
    expect(loaded?.props.accessibilityLabel).toContain("Fully booked");
    expect(hiddenText(loaded)).toEqual([
      expect.not.stringContaining("Fully booked"),
    ]);
    expect(findAll(loaded, "Animated.View")).toHaveLength(0);
    expect(findAll(pending, "Text").map(textOf)).toEqual(
      findAll(loaded, "Text").map(textOf)
    );
  } finally {
    registry.dispose();
  }
});

test.each([
  { screen: "Find space", element: () => <SpaceChooserScreen /> },
  {
    screen: "Today",
    element: (today: ReturnType<typeof pragueToday>) => (
      <TodaySpaces today={today} />
    ),
  },
])(
  "$screen still offers Team Table beside the retry when the other spaces can't load",
  async ({ element }) => {
    const workspace = FakeWorkspace.forKind("linked");
    const { registry } = makeFakeCustomerData("linked", workspace);
    fakeBooking(workspace).reject(
      "listOfferings",
      new CustomerServiceUnavailable(),
      10
    );
    const today = pragueToday(registry.get(bookingClockAtom));
    const release = registry.mount(accountAtom);
    const links = () =>
      findAll(renderScreen(registry, element(today)), "Pressable").filter(
        ({ props }) => props.role === "link"
      );
    try {
      await settle(registry, accountAtom);
      await settle(registry, bookingOfferingsAtom("en-US"));
      expect(links()).toHaveLength(0);

      await settle(registry, teamTableOfferingsAtom("en-US"));
      const [teamTable, ...others] = links();
      expect(others).toHaveLength(0);
      if (typeof teamTable?.props.onPress !== "function")
        throw new Error("Missing Team Table card");
      teamTable.props.onPress();
      expect(push).toHaveBeenLastCalledWith(teamTableBookingHref(today));
      expect(
        findAll(renderScreen(registry, element(today)), "Text").map(textOf)
      ).toContain(m.account_retry({}, { locale: "en-US" }));
    } finally {
      release();
      registry.dispose();
    }
  }
);
