import { expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { CustomerReservationOrderId } from "@deskohub/workspace-customer-api";
import { RegistryContext } from "@effect/atom-react";
import { Effect, Option } from "effect";
import { AsyncResult } from "effect/reactivity";
import type { NativeStackNavigationOptions } from "expo-router";
import {
  type AriaAttributes,
  act,
  createElement,
  type ReactElement,
  useEffect,
  useState,
} from "react";
import type { PressableProps, TextInputProps, ViewProps } from "react-native";
import * as ReactNative from "react-native";
import {
  orderStatusHref,
  reservationsHref,
} from "../../booking/booking-routes";
import { accountAtom } from "../../customer-api/customer-data-runtime";
import {
  makeFakeCustomerData,
  settle,
} from "../../customer-api/testing/customer-data-test-registry";
import { FakeWorkspace } from "../../customer-api/testing/fake-workspace";
import {
  sampleOrderIds,
  sampleTeamTableReservation,
} from "../../customer-api/testing/sample-fixtures";
import { withSampleHistory } from "../../customer-api/testing/sample-history";
import { AppLocaleProvider } from "../../i18n/locale-context";
import { m } from "../../i18n/messages";
import { clientRoot } from "../../testing/client-root";
import { eventually } from "../../testing/eventually";
import { expoRouterStandIn } from "../../testing/expo-router-stand-in";
import { TestWindowDimensions } from "../../testing/window-dimensions";
import { elementTree, find } from "../../ui/testing/element-tree";
import { orderChanged, orderStatusAtoms } from "./order-status-state";
import { reservationHistoryAtom } from "./reservations-list-state";

let params: { orderId: string; after?: string } = { orderId: "" };
let screenOptions: NativeStackNavigationOptions | undefined;
let activeRoute: ReactElement | undefined;
let runFocusEffects = false;
const focusChanges = new Set<() => void>();
/** Leaves the route for another tab, or comes back to it; it stays mounted. */
const focusRoute = (focused: boolean) =>
  act(async () => {
    runFocusEffects = focused;
    for (const changed of [...focusChanges]) changed();
  });
const router = {
  push: mock((_href: unknown) => {}),
  replace: mock((_href: unknown) => {}),
  dismissTo: mock((_href: unknown) => {}),
  back: mock(() => {}),
  canGoBack: () => true,
};

mock.module("expo-router", () => ({
  ...expoRouterStandIn({
    useFocusEffect: (effect: () => undefined | (() => void)) => {
      const [change, setChange] = useState(0);
      useEffect(() => {
        const changed = () => setChange((count) => count + 1);
        focusChanges.add(changed);
        return () => {
          focusChanges.delete(changed);
        };
      }, []);
      // biome-ignore lint/correctness/useExhaustiveDependencies: a change of focus runs the effect again.
      useEffect(
        () => (runFocusEffects ? effect() : undefined),
        [effect, change]
      );
    },
    useLocalSearchParams: () => params,
    useNavigation: () => ({
      getState: () => ({ routes: [] }),
      isFocused: () => runFocusEffects,
    }),
    useRouter: () => router,
  }),
  Stack: Object.assign(() => activeRoute, {
    Screen: ({ options }: { options: NativeStackNavigationOptions }) => {
      screenOptions = options;
      return null;
    },
  }),
}));

// React DOM needs plain styles where native View permits falsy values and
// Pressable accepts a callback. Keep the pane width and row semantics.
const nativeStandIn = { ...ReactNative };
mock.module("react-native", () => ({
  ...nativeStandIn,
  View: ({ children, style, ...props }: ViewProps) => {
    const flat = ReactNative.StyleSheet.flatten(style);
    return (
      <div
        role={props.role}
        aria-hidden={props["aria-hidden"]}
        style={{
          display: flat?.display,
          flexDirection: flat?.flexDirection,
          width: typeof flat?.width === "number" ? flat.width : undefined,
        }}
      >
        {children}
      </div>
    );
  },
  Pressable: ({
    children,
    onPress,
    ...props
  }: Omit<PressableProps, "onPress"> &
    Pick<AriaAttributes, "aria-current"> & { onPress?: () => void }) =>
    createElement(
      "div",
      {
        role: props.role,
        "aria-label": props["aria-label"],
        "aria-current": props["aria-current"],
        "data-pressable": true,
        "data-native-selected": props["aria-selected"],
        onClick: onPress,
      },
      typeof children === "function"
        ? children({ pressed: false, hovered: false })
        : children
    ),
  TextInput: ({ value, onChangeText, "aria-label": label }: TextInputProps) => (
    <input
      aria-label={label}
      value={value}
      onInput={(event) => onChangeText?.(event.currentTarget.value)}
    />
  ),
}));

const { default: ReservationsRoute } = await import(
  "../../../app/(account)/(tabs)/reservations/index"
);
const { default: ReservationsLayout } = await import(
  "../../../app/(account)/(tabs)/reservations/_layout"
);
const { default: ReservationStatusRoute } = await import(
  "../../../app/(account)/(tabs)/reservations/[orderId]/index"
);
const { OrderStatusScreen, ReservationPaneHeading } = await import(
  "./order-status-screen"
);
const { ReservationsListScreen } = await import("./reservations-list-screen");
const { StatusBarObserverContext } = await import(
  "../../ui/focused-status-bar"
);
const { SplitPane } = await import("../../ui/split-pane");
const { ToastProvider } = await import("../../ui/toast");

const root = clientRoot({ keepFetch: true });
const pressables = (selector = "[data-pressable]") =>
  root.container().querySelectorAll<HTMLElement>(selector);

const fixture = async (
  history: "upcoming" | "empty" | "four-past",
  account: "available" | "loading" | "failed" | "gated" = "available"
) => {
  const kind = account === "gated" ? "completion-required" : "linked";
  const workspace = withSampleHistory(
    FakeWorkspace.forKind(kind),
    history === "four-past" ? "nothing-upcoming" : history
  );
  if (history === "four-past") {
    const row = workspace.data.history.past[0];
    if (row === undefined) throw new Error("Expected a sample past booking");
    workspace.data = {
      ...workspace.data,
      invited: { current: [], past: [] },
      history: {
        ...workspace.data.history,
        past: Array.from({ length: 4 }, (_, index) => ({
          ...row,
          id: `fixture-past-${index}`,
          orderId: CustomerReservationOrderId.make(`fixture-order-${index}`),
        })),
      },
    };
  }
  if (account === "loading") workspace.fail("getAccount", "hang");
  if (account === "failed") workspace.fail("getAccount", "service-unavailable");
  const { registry } = makeFakeCustomerData(kind, workspace);
  registry.mount(accountAtom);
  if (account !== "loading") await settle(registry, accountAtom);
  if (account === "available") {
    registry.mount(reservationHistoryAtom);
    await settle(registry, reservationHistoryAtom);
  }
  const statusBars = new Map<symbol, "dark" | "light">();
  const observe = (style: "dark" | "light") => {
    const owner = Symbol();
    statusBars.set(owner, style);
    return () => statusBars.delete(owner);
  };
  const within = (width: number, node: ReactElement, fontScale = 2) => (
    <TestWindowDimensions value={{ width, height: 800, scale: 2, fontScale }}>
      <RegistryContext.Provider value={registry}>
        <AppLocaleProvider locale="en-US">
          <StatusBarObserverContext value={observe}>
            <ToastProvider>{node}</ToastProvider>
          </StatusBarObserverContext>
        </AppLocaleProvider>
      </RegistryContext.Provider>
    </TestWindowDimensions>
  );
  const { error } = console;
  const warnings = spyOn(console, "error").mockImplementation((...args) => {
    if (
      !/incorrect casing|does not recognize the|non-boolean attribute|unrecognized in this browser|Unknown event handler property/.test(
        String(args[0])
      )
    ) {
      error(...args);
    }
  });
  return {
    registry,
    workspace,
    within,
    statusBars,
    render: (width: number, node: ReactElement, fontScale?: number) =>
      root.render(within(width, node, fontScale)),
    dispose: async () => {
      await root.render(null);
      warnings.mockRestore();
      registry.dispose();
    },
  };
};

test("an empty Reservations list leaves the expanded detail blank", async () => {
  const screen = await fixture("empty");
  try {
    await screen.render(1024, <ReservationsRoute />);
    expect(root.container().querySelectorAll("scrollview")).toHaveLength(1);
    expect(root.container().querySelector("[aria-current]")).toBeNull();
    expect(root.container().querySelector('[style*="400px"]')).not.toBeNull();
    expect([...screen.statusBars.values()]).toEqual(["dark"]);
  } finally {
    await screen.dispose();
  }
});

test.each(["loading", "failed", "gated"] as const)(
  "the expanded list handles an account that is %s",
  async (account) => {
    const screen = await fixture("upcoming", account);
    try {
      await screen.render(1024, <ReservationsRoute />);
      expect(root.container().querySelectorAll("scrollview")).toHaveLength(
        account === "loading" ? 2 : 1
      );
      expect(root.container().querySelector('[style*="400px"]')).not.toBeNull();
      expect(root.container().querySelector("[aria-current]")).toBeNull();
      if (account === "loading") {
        expect(root.container().textContent).toContain(
          m.reservations_status_title({}, { locale: "en-US" })
        );
        expect(
          root.container().querySelectorAll('[role="progressbar"]').length
        ).toBeGreaterThanOrEqual(2);
      }
      expect([...screen.statusBars.values()]).toEqual(["dark"]);
      expect(screen.workspace.calls).not.toContain("listReservations");
      expect(screen.workspace.calls).not.toContain("getReservationStatus");
    } finally {
      await screen.dispose();
    }
  }
);

test("History stays expanded while opening one of its bookings", async () => {
  const screen = await fixture("four-past");
  const bookings = () => pressables('[data-pressable][role="link"]');
  try {
    activeRoute = <ReservationsRoute />;
    await screen.render(1024, <ReservationsLayout />);
    const historyLabel = m.reservations_filter_history({}, { locale: "en-US" });
    const history = Array.from(pressables('[data-pressable][role="tab"]')).find(
      (tab) => tab.textContent === historyLabel
    );
    if (history === undefined) throw new Error("Expected History tab");
    await act(async () => history.click());
    expect(bookings()).toHaveLength(4);
    expect(root.container().querySelector("[aria-current]")).toBeNull();
    const fourth = screen.workspace.data.history.past[3]?.orderId;
    const third = screen.workspace.data.history.past[2]?.orderId;
    if (fourth === undefined || third === undefined)
      throw new Error("Expected four past bookings");
    await act(async () => bookings()[3]?.click());
    expect(router.push).toHaveBeenLastCalledWith(orderStatusHref(fourth));

    params = { orderId: fourth };
    activeRoute = <ReservationStatusRoute />;
    await screen.render(1024, <ReservationsLayout />);
    expect(bookings()).toHaveLength(4);
    await act(async () => bookings()[2]?.click());
    expect(router.replace).toHaveBeenLastCalledWith(orderStatusHref(third));
  } finally {
    router.push.mockClear();
    router.replace.mockClear();
    activeRoute = undefined;
    await screen.dispose();
  }
});

test("the featured preview keeps its order through a list change and resize", async () => {
  const screen = await fixture("upcoming");
  try {
    await screen.render(1024, <ReservationsRoute />);
    const preview = root.container().querySelectorAll("scrollview")[1];
    expect(preview).toBeDefined();
    expect(root.container().querySelector("[aria-current]")).not.toBeNull();
    const { history } = screen.workspace.data;
    screen.workspace.data = {
      ...screen.workspace.data,
      history: { ...history, current: history.current.slice(1) },
    };
    await act(async () => {
      screen.registry.refresh(reservationHistoryAtom);
      await settle(screen.registry, reservationHistoryAtom);
    });
    expect(root.container().querySelectorAll("scrollview")[1]).toBe(preview);
    expect(root.container().querySelector("[aria-current]")).toBeNull();
    await screen.render(600, <ReservationsRoute />);
    expect(preview?.closest('[aria-hidden="true"]')).not.toBeNull();
    await screen.render(1024, <ReservationsRoute />);
    expect(root.container().querySelectorAll("scrollview")[1]).toBe(preview);
  } finally {
    await screen.dispose();
  }
});

test("returning from a missing featured preview clears the selection and refreshes the list", async () => {
  const screen = await fixture("upcoming");
  const orderId = screen.workspace.data.history.current[0]?.orderId;
  if (orderId === undefined) throw new Error("Expected a featured booking");
  const orders = new Map(screen.workspace.data.orders);
  orders.delete(orderId);
  screen.workspace.data = { ...screen.workspace.data, orders };
  const reads = (endpoint: string) =>
    screen.workspace.calls.filter((call) => call === endpoint).length;
  try {
    runFocusEffects = true;
    await screen.render(1024, <ReservationsRoute />);
    await act(async () => {
      await settle(screen.registry, orderStatusAtoms.status(orderId));
    });
    expect(root.container().querySelectorAll("scrollview")).toHaveLength(2);
    const label = m.reservations_go_to_list({}, { locale: "en-US" });
    const goToList = Array.from(pressables()).find(
      (button) => button.textContent === label
    );
    if (goToList === undefined) throw new Error("Expected a missing preview");
    const initialReads = reads("listReservations");
    await act(async () => {
      goToList.click();
      await settle(screen.registry, reservationHistoryAtom);
    });
    expect(reads("listReservations")).toBeGreaterThan(initialReads);
    expect(reads("getReservationStatus")).toBe(1);
    expect(root.container().querySelector("[aria-current]")).toBeNull();
    expect(root.container().querySelectorAll("scrollview")).toHaveLength(1);
  } finally {
    runFocusEffects = false;
    await screen.dispose();
  }
});

test("split-pane reservation titles have full row width at large text sizes", async () => {
  const screen = await fixture("upcoming");
  const { history } = screen.workspace.data;
  // Only a row with a badge beside its title stacks.
  screen.workspace.data = {
    ...screen.workspace.data,
    history: {
      ...history,
      current: history.current.map((row) => ({ ...row, status: "pending" })),
    },
  };
  screen.registry.refresh(reservationHistoryAtom);
  await settle(screen.registry, reservationHistoryAtom);
  const stacked = () =>
    root
      .container()
      .querySelector(
        '[data-pressable][role="link"] > div > div[style*="flex-direction: column"]'
      );
  try {
    await screen.render(1280, <ReservationsRoute />, 1);
    expect(stacked()).toBeNull();
    await screen.render(1280, <ReservationsRoute />, 2);
    expect(stacked()).not.toBeNull();
  } finally {
    await screen.dispose();
  }
});

test("a linked detail and its selected row survive the split breakpoint at 200% font size", async () => {
  const screen = await fixture("upcoming");
  const orderId = screen.workspace.data.history.current[0]?.orderId;
  if (orderId === undefined) throw new Error("Expected a selectable booking");
  params = { orderId };
  try {
    await screen.render(1023, <ReservationStatusRoute />);
    expect(screenOptions?.headerShown).toBe(true);
    const detail = root.container().querySelector("scrollview");
    expect(detail).not.toBeNull();
    await screen.render(1024, <ReservationStatusRoute />);
    expect(screenOptions?.headerShown).toBe(false);
    expect(root.container().querySelectorAll("scrollview")).toHaveLength(2);
    expect(root.container().querySelector('[style*="400px"]')).not.toBeNull();
    const selected = root.container().querySelectorAll('[aria-current="page"]');
    expect(selected).toHaveLength(1);
    expect(selected[0]?.getAttribute("data-native-selected")).toBe("true");
    expect([...screen.statusBars.values()]).toEqual(["dark"]);
    await screen.render(600, <ReservationStatusRoute />);
    expect(screenOptions?.headerShown).toBe(true);
    expect(root.container().querySelectorAll("scrollview")).toHaveLength(1);
    expect(root.container().querySelector("scrollview")).toBe(detail);
    expect(router.replace).not.toHaveBeenCalled();
  } finally {
    await screen.dispose();
  }
});

test.each(["author", "customer", "missing history"] as const)(
  "Team Table guest additions and actions for %s",
  async (viewer) => {
    const screen = await fixture("upcoming");
    const { registry, workspace } = screen;
    const orderId = sampleOrderIds.teamTable;
    const email = testEmailAddress("new-table-guest");
    const row = sampleTeamTableReservation(new Date());
    const party =
      viewer === "author"
        ? { kind: "booked-for" as const, customerName: null }
        : { kind: "booked-by" as const, authorName: null };
    workspace.data = {
      ...workspace.data,
      history: {
        ...workspace.data.history,
        current: viewer === "missing history" ? [] : [{ ...row, party }],
      },
    };
    registry.refresh(reservationHistoryAtom);
    await settle(registry, reservationHistoryAtom);
    const addLabel = m.reservations_table_add_invitee({}, { locale: "en-US" });
    const addButton = () =>
      Array.from(pressables()).find(
        (button) => button.textContent === addLabel
      );
    params = { orderId };
    runFocusEffects = true;
    try {
      await screen.render(360, <ReservationStatusRoute />, 2);
      await act(async () => {
        await settle(registry, orderStatusAtoms.status(orderId));
      });
      const { textContent } = root.container();
      const locale = { locale: "en-US" } as const;
      expect(
        textContent?.includes(m.reservations_invoice_row({}, locale))
      ).toBe(viewer !== "author");
      expect(textContent?.includes(m.reservationShowPinCode({}, locale))).toBe(
        viewer !== "author"
      );
      const input = root.container().querySelector("input");
      if (!input) throw new Error("Expected the invitee email field");
      await act(async () => {
        input.value = email;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const submit = addButton();
      if (!submit) throw new Error("Expected Add invitee");
      await act(async () => {
        submit.click();
        await Effect.runPromise(
          eventually(() =>
            Option.exists(
              AsyncResult.value(registry.get(orderStatusAtoms.status(orderId))),
              ({ order }) =>
                order.people?.invitees.some(
                  (invitee) => invitee.email === email
                ) === true
            )
          )
        );
      });
      expect(
        workspace.calls.filter((call) => call === "addInvitees")
      ).toHaveLength(1);
      expect(
        workspace.calls.filter((call) => call === "getStatus")
      ).toHaveLength(2);
      // The list names the Team Table, so only an unlisted one is looked up.
      expect(
        workspace.calls.filter((call) => call === "getReservationStatus")
      ).toHaveLength(viewer === "missing history" ? 1 : 0);
      expect(root.container().textContent).toContain(email);
      expect(addButton()).toBeUndefined();
    } finally {
      runFocusEffects = false;
      await screen.dispose();
    }
  }
);

test.each([
  ["before its end", 1, true],
  ["once it has ended", -1, false],
] as const)(
  "a Team Table shortened to an end between slots offers the invitee form %s",
  async (_name, minutesLeft, offered) => {
    const screen = await fixture("upcoming");
    const { registry, workspace } = screen;
    const orderId = sampleOrderIds.teamTable;
    const locale = { locale: "en-US" } as const;
    const endsAt = new Date(Date.now() + minutesLeft * 60_000).toISOString();
    const listed = workspace.data.orders.get(orderId);
    if (listed?.teamTable === undefined)
      throw new Error("Expected the sample Team Table");
    const { product: _product, ...teamTable } = listed.teamTable;
    workspace.data = {
      ...workspace.data,
      orders: new Map(workspace.data.orders).set(orderId, {
        ...listed,
        teamTable: { ...teamTable, endsAt, inviteeAdditionEndsAt: endsAt },
      }),
      history: {
        ...workspace.data.history,
        current: [
          {
            ...sampleTeamTableReservation(new Date()),
            product: { kind: "other", family: "table" },
          },
        ],
      },
    };
    registry.refresh(reservationHistoryAtom);
    await settle(registry, reservationHistoryAtom);
    params = { orderId };
    runFocusEffects = true;
    try {
      await screen.render(360, <ReservationStatusRoute />, 2);
      await act(async () => {
        await settle(registry, orderStatusAtoms.status(orderId));
      });
      expect(root.container().querySelector("input") !== null).toBe(offered);
      expect(root.container().textContent).toContain(
        m.reservations_seats({ count: 3 }, locale)
      );
    } finally {
      runFocusEffects = false;
      await screen.dispose();
    }
  }
);

test("a refused invitee keeps the address and says why after the booking is read again", async () => {
  const screen = await fixture("upcoming");
  const { registry, workspace } = screen;
  const orderId = sampleOrderIds.teamTable;
  const locale = { locale: "en-US" } as const;
  const email = testEmailAddress("team.table.guest");
  params = { orderId };
  runFocusEffects = true;
  try {
    await screen.render(360, <ReservationStatusRoute />, 2);
    await act(async () => {
      await settle(registry, orderStatusAtoms.status(orderId));
    });
    const input = root.container().querySelector("input");
    if (!input) throw new Error("Expected the invitee email field");
    await act(async () => {
      input.value = email;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const submit = Array.from(pressables()).find(
      (button) =>
        button.textContent === m.reservations_table_add_invitee({}, locale)
    );
    if (!submit) throw new Error("Expected Add invitee");
    const statusReads = () =>
      workspace.calls.filter((call) => call === "getStatus").length;
    const readsBefore = statusReads();
    await act(async () => {
      submit.click();
      await Effect.runPromise(
        eventually(
          () =>
            statusReads() > readsBefore &&
            !registry.get(orderStatusAtoms.status(orderId)).waiting
        )
      );
    });
    expect(root.container().querySelector("input")).toBe(input);
    expect(root.container().textContent).toContain(
      m.reservations_table_invitee_duplicate({}, locale)
    );
  } finally {
    runFocusEffects = false;
    await screen.dispose();
  }
});

/** An open booking, left for another tab and returned to later. */
const openBooking = async () => {
  const screen = await fixture("upcoming");
  const { registry, workspace } = screen;
  const orderId = sampleOrderIds.fulfilled;
  const status = orderStatusAtoms.status(orderId);
  const opened = Date.now();
  const quiet = () =>
    act(async () => {
      await Effect.runPromise(
        eventually(() => {
          const shown = registry.get(status);
          return !(AsyncResult.isInitial(shown) || shown.waiting);
        })
      );
    });
  params = { orderId };
  runFocusEffects = true;
  await screen.render(360, <ReservationStatusRoute />, 1);
  await quiet();
  return {
    ...screen,
    status,
    reads: () =>
      workspace.calls.filter((call) => call === "getReservationStatus").length,
    /** Another tab until `seconds` after opening, then the booking again. */
    comeBackAt: async (seconds: number) => {
      await focusRoute(false);
      setSystemTime(new Date(opened + seconds * 1000));
      await focusRoute(true);
      await quiet();
    },
    retry: async () => {
      const again = Array.from(pressables()).find(
        ({ textContent }) =>
          textContent === m.account_retry({}, { locale: "en-US" })
      );
      if (!again) throw new Error("Expected Try again");
      await act(async () => again.click());
      await quiet();
    },
    dispose: async () => {
      setSystemTime();
      runFocusEffects = false;
      await screen.dispose();
    },
  };
};

test.each([
  ["a right clock", 0],
  ["a clock ten minutes slow", 600_000],
  ["a clock ten minutes fast", -600_000],
])(
  "coming back to an open booking from another tab waits as long as the server said, with %s",
  async (_, clockAheadMillis) => {
    const booking = await openBooking();
    try {
      expect(booking.reads()).toBe(1);
      booking.workspace.clockAheadMillis = clockAheadMillis;
      booking.workspace.rateLimitedForSeconds = 839;
      booking.workspace.fail("getReservationStatus", "rate-limited");
      await booking.comeBackAt(61);
      expect(booking.reads()).toBe(2);

      await booking.comeBackAt(200);
      await booking.comeBackAt(899);
      await booking.retry();
      expect(booking.reads()).toBe(2);
      expect(
        Option.isSome(AsyncResult.value(booking.registry.get(booking.status)))
      ).toBe(true);

      await booking.comeBackAt(900);
      expect(booking.reads()).toBe(3);
    } finally {
      await booking.dispose();
    }
  }
);

test("coming back to an open booking within a minute shows it as it was", async () => {
  const booking = await openBooking();
  try {
    await booking.comeBackAt(59);
    expect(booking.reads()).toBe(1);
    await booking.comeBackAt(61);
    expect(booking.reads()).toBe(2);
  } finally {
    await booking.dispose();
  }
});

test("a booking changed on another screen is read at once on the way back", async () => {
  const booking = await openBooking();
  try {
    await focusRoute(false);
    booking.registry.update(
      orderStatusAtoms.focus(sampleOrderIds.fulfilled),
      orderChanged
    );
    await booking.comeBackAt(5);
    expect(booking.reads()).toBe(2);
  } finally {
    await booking.dispose();
  }
});

test("selecting another wide booking replaces the route and payment return closes to Reservations", async () => {
  const screen = await fixture("upcoming");
  const [first, second] = screen.workspace.data.history.current;
  if (first?.orderId === undefined || second?.orderId === undefined) {
    throw new Error("Expected two selectable bookings");
  }
  params = { orderId: first.orderId, after: "payment" };
  try {
    await screen.render(1024, <ReservationStatusRoute />);
    const close = pressables(
      `[data-pressable][aria-label="${m.navigation_close({}, { locale: "en-US" })}"]`
    )[0];
    expect(close).toBeDefined();
    expect(close?.closest("scrollview")).toBeNull();

    const tree = elementTree(ReservationStatusRoute, {}, (node) =>
      screen.within(1024, node)
    );
    const split = find(tree, SplitPane)?.props;
    const list = find(split?.list, ReservationsListScreen)?.props?.selection;
    list?.onSelect(first.orderId);
    expect(router.replace).not.toHaveBeenCalled();
    list?.onSelect(second.orderId);
    expect(router.replace).toHaveBeenCalledWith(
      orderStatusHref(second.orderId)
    );
    const heading = find(
      find(split?.children, OrderStatusScreen)?.props.heading,
      ReservationPaneHeading
    );
    expect(heading?.props.closes).toBe(true);
    heading?.props.onBack?.();
    expect(router.dismissTo).toHaveBeenCalledWith(reservationsHref);
    expect(router.back).not.toHaveBeenCalled();
  } finally {
    await screen.dispose();
  }
});
