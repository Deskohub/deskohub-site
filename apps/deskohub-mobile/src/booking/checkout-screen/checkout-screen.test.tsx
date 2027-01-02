import { expect, mock, spyOn, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { CustomerReservationOrderId } from "@deskohub/workspace-customer-api";
import { RegistryContext } from "@effect/atom-react";
import { Effect, Option } from "effect";
import type { Href } from "expo-router";
import { act, createContext, createElement, useContext } from "react";
import type {
  ModalProps,
  PressableProps,
  TextInputProps,
  ViewProps,
} from "react-native";
import * as ReactNative from "react-native";
import { AppLocaleProvider } from "../../i18n/locale-context";
import { m } from "../../i18n/messages";
import { clientRoot } from "../../testing/client-root";
import { expoRouterStandIn } from "../../testing/expo-router-stand-in";
import { emailWithBreak } from "../../ui/email-with-break";
import { teamTableBookAgainHref } from "../booking-preselection";
import { checkoutRequestAtom } from "../checkout/checkout-request";
import { openOrdersAtom } from "../checkout/open-orders";
import { teamTableCalendarAtom } from "../data/booking-queries";
import { fakeHoldDuration } from "../testing/fake-booking-api";
import { makeFakeCheckout } from "../testing/fake-checkout";
import { detailsDraftAtom } from "./details-draft";

const RouteContext = createContext({ focused: true, search: "" });
const router = {
  push: mock((_href: Href) => undefined),
  navigate: mock(
    (_href: Href, _options?: { withAnchor?: boolean }) => undefined
  ),
  dismissTo: mock((_href: Href) => undefined),
};

mock.module("expo-router", () => ({
  ...expoRouterStandIn({
    useRouter: () => router,
    useIsFocused: () => useContext(RouteContext).focused,
    useNavigation: () => {
      const { focused } = useContext(RouteContext);
      return { isFocused: () => focused };
    },
    useLocalSearchParams: () =>
      Object.fromEntries(new URLSearchParams(useContext(RouteContext).search)),
  }),
  Stack: { Screen: () => null },
}));

// Expose native controls to the DOM while keeping the production form,
// review, and dialog mounted and running their own React code.
const native = { ...ReactNative };
mock.module("react-native", () => ({
  ...native,
  View: (props: ViewProps) =>
    createElement(
      "div",
      { role: props.role, "aria-label": props["aria-label"] },
      props.children
    ),
  Pressable: ({
    children,
    disabled,
    onPress,
    ...props
  }: Omit<PressableProps, "onPress"> & { onPress?: () => void }) => (
    <button
      type="button"
      role={props.role}
      aria-label={props["aria-label"] ?? props.accessibilityLabel}
      data-native-selected={props["aria-selected"]}
      data-native-checked={props["aria-checked"]}
      disabled={disabled ?? undefined}
      onClick={onPress}
    >
      {typeof children === "function"
        ? children({ pressed: false, hovered: false })
        : children}
    </button>
  ),
  TextInput: ({ value, onChangeText, "aria-label": label }: TextInputProps) => (
    <input
      aria-label={label}
      value={value}
      onInput={(event) => onChangeText?.(event.currentTarget.value)}
    />
  ),
  Modal: ({ visible, children }: ModalProps) => (visible ? children : null),
}));

const { default: Book } = await import("../../../app/(account)/(tabs)/book");
const { default: Cowork } = await import("../../../app/(account)/book/cowork");
const { default: TeamTable } = await import(
  "../../../app/(account)/book/table"
);
const { default: Checkout } = await import(
  "../../../app/(account)/book/checkout"
);
const { ToastProvider } = await import("../../ui/toast");

const root = clientRoot({ keepFetch: true });
const language = { locale: "en-US" } as const;
const button = (label: string, within: ParentNode = root.container()) =>
  Array.from(within.querySelectorAll("button")).find(
    (node) => (node.getAttribute("aria-label") ?? node.textContent) === label
  );

const waitFor = async <A,>(read: () => A | null | undefined, label: string) => {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const value = read();
    if (value != null) return value;
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  }
  throw new Error(`Could not find ${label}`);
};

const press = async (label: string, within?: ParentNode) => {
  const control = await waitFor(() => {
    const found = button(label, within);
    return found?.disabled === false ? found : undefined;
  }, label);
  await act(async () => control.click());
};

const field = (label: string) =>
  root
    .container()
    .querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);

const fill = async (label: string, value: string) => {
  const input = await waitFor(() => field(label), label);
  await act(async () => {
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

const silenceNativeWarnings = () => {
  const { error } = console;
  return spyOn(console, "error").mockImplementation((...args) => {
    if (
      !/incorrect casing|does not recognize the|non-boolean attribute|unrecognized in this browser|Unknown event handler property/.test(
        String(args[0])
      )
    ) {
      error(...args);
    }
  });
};

test("a payable mobile reservation can use an account's saved card", async () => {
  const checkout = await makeFakeCheckout();
  checkout.workspace.savedCards = {
    enabled: true,
    cards: [{ contractId: "dh123456789abc", suffix: "1234", circuit: "VISA" }],
  };
  checkout.registry.set(checkoutRequestAtom, Option.some(checkout.request()));
  const warnings = silenceNativeWarnings();
  const checkoutContent = () =>
    root.container().querySelector('[aria-label="Checkout"]');
  try {
    await root.render(
      <RegistryContext.Provider value={checkout.registry}>
        <AppLocaleProvider locale={language.locale}>
          <ToastProvider>
            <RouteContext.Provider value={{ focused: true, search: "" }}>
              <section aria-label="Checkout">
                <Checkout />
              </section>
            </RouteContext.Provider>
          </ToastProvider>
        </AppLocaleProvider>
      </RegistryContext.Provider>
    );
    await press(m.booking_details_continue({}, language), checkoutContent()!);
    const savedCardLabel = m.payment_methods_card_brand(
      { brand: "VISA", suffix: "1234" },
      language
    );
    await press(savedCardLabel, checkoutContent()!);
    expect(
      checkoutContent()?.querySelector(
        '[role="radio"][data-native-checked="true"]'
      )?.textContent
    ).toBe(savedCardLabel);
    const agreement = await waitFor(
      () =>
        checkoutContent()?.querySelector<HTMLButtonElement>(
          '[role="checkbox"]:not(:disabled)'
        ),
      "checkout agreement"
    );
    await act(async () => agreement.click());
    const pay = await waitFor(
      () =>
        Array.from(
          checkoutContent()?.querySelectorAll<HTMLButtonElement>("button") ?? []
        ).find((candidate) =>
          candidate.textContent?.startsWith("Order and pay")
        ),
      "pay action"
    );
    await act(async () => pay.click());
    const submission = await waitFor(
      () =>
        checkout.booking.calls.findLast(
          (call) => call.endpoint === "submitCheckout"
        ),
      "saved-card checkout submission"
    );
    expect(submission.input.savedCardId).toBe("dh123456789abc");
    await waitFor(
      () => checkout.browser.opened[0],
      "the payment browser opening"
    );
    expect(checkout.browser.opened[0]?.paymentUrl).toMatch(/^https:\/\//);
  } finally {
    await root.render(null);
    checkout.dispose();
    warnings.mockRestore();
  }
});

test.each([
  ["the answer was lost", "transport-failure"],
  ["the payment page opened", undefined],
] as const)(
  "a payment sent once is never sent from the checkout again, however it is opened: %s",
  async (_, outcome) => {
    const checkout = await makeFakeCheckout();
    checkout.browser.answerWith(Effect.never);
    checkout.registry.set(checkoutRequestAtom, Option.some(checkout.request()));
    const warnings = silenceNativeWarnings();
    const show = (shown: boolean) =>
      root.render(
        <RegistryContext.Provider value={checkout.registry}>
          <AppLocaleProvider locale={language.locale}>
            <ToastProvider>
              <RouteContext.Provider value={{ focused: shown, search: "" }}>
                {shown && <Checkout />}
              </RouteContext.Provider>
            </ToastProvider>
          </AppLocaleProvider>
        </RegistryContext.Provider>
      );
    const payButton = () =>
      Array.from(
        root.container().querySelectorAll<HTMLButtonElement>("button")
      ).find(({ textContent }) => textContent?.startsWith("Order and pay"));
    const submissions = () =>
      checkout.booking.endpoints.filter((name) => name === "submitCheckout")
        .length;
    const turns = () =>
      act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    try {
      await show(true);
      await press(m.booking_details_continue({}, language));
      const agreement = await waitFor(
        () =>
          root
            .container()
            .querySelector<HTMLButtonElement>(
              '[role="checkbox"]:not(:disabled)'
            ),
        "checkout agreement"
      );
      await act(async () => agreement.click());
      if (outcome) checkout.booking.fail("submitCheckout", outcome);
      const pay = await waitFor(payButton, "pay action");
      await act(async () => {
        pay.click();
        pay.click();
      });
      await waitFor(() => submissions() > 0 || undefined, "the submission");
      await turns();
      expect(submissions()).toBe(1);

      // Back and Forward, twice; then the same request opened once more.
      for (const round of [1, 2, 3]) {
        await show(false);
        if (round === 3) {
          checkout.registry.set(
            checkoutRequestAtom,
            Option.map(
              checkout.registry.get(checkoutRequestAtom),
              (sent) => sent
            )
          );
        }
        router.navigate.mockClear();
        router.dismissTo.mockClear();
        await show(true);
        await turns();
        expect(payButton()).toBeUndefined();
        expect(
          router.navigate.mock.calls.length + router.dismissTo.mock.calls.length
        ).toBeGreaterThan(0);
      }
      expect(submissions()).toBe(1);
      expect(
        checkout.booking.endpoints.filter((name) => name === "createCheckout")
      ).toHaveLength(1);
    } finally {
      await root.render(null);
      checkout.dispose();
      warnings.mockRestore();
    }
  }
);

const guestEmail = (number: number) =>
  `${m.booking_team_table_guest_label({ number }, language)} — ${m.booking_office_person_email_label({}, language)}`;

const showTeamTable = (
  checkout: Awaited<ReturnType<typeof makeFakeCheckout>>,
  { checkingOut = false, restarting = false, seats = 2 } = {}
) => {
  const href = teamTableBookAgainHref({
    family: "table",
    seats,
    date: checkout.booking.dateIn(20),
    startTime: "10:00",
    endTime: "10:15",
  });
  const query = new URLSearchParams(href.split("?")[1]);
  if (restarting) query.set("restart", "hold_expired");
  return root.render(
    <RegistryContext.Provider value={checkout.registry}>
      <AppLocaleProvider locale={language.locale}>
        <ToastProvider>
          <RouteContext.Provider
            value={{ focused: true, search: query.toString() }}
          >
            {checkingOut ? <Checkout /> : <TeamTable />}
          </RouteContext.Provider>
        </ToastProvider>
      </AppLocaleProvider>
    </RegistryContext.Provider>
  );
};

test("a failed Team Table calendar refresh can be retried before checkout", async () => {
  const checkout = await makeFakeCheckout();
  checkout.booking.tableSeats = [4];
  const continueLabel = m.booking_continue({}, language);
  const warnings = silenceNativeWarnings();
  try {
    await showTeamTable(checkout);
    await fill(guestEmail(1), testEmailAddress("retry-guest"));
    await waitFor(
      () => button(continueLabel)?.disabled === false || undefined,
      "available preselection"
    );
    checkout.workspace.fail("getAvailability", "service-unavailable");
    await act(async () =>
      checkout.registry.refresh(teamTableCalendarAtom({ seats: 2 }))
    );
    await press(m.account_retry({}, language));
    await press(continueLabel);
    expect(
      button(m.booking_team_table_access_acknowledge({}, language))
    ).toBeUndefined();
    expect(router.push).toHaveBeenLastCalledWith("/book/checkout");
  } finally {
    await root.render(null);
    checkout.dispose();
    warnings.mockRestore();
  }
});

test("a contact can book a Team Table for two invitees without attending", async () => {
  const checkout = await makeFakeCheckout();
  checkout.booking.tableSeats = [4];
  const guestOne = testEmailAddress("team-guest-one");
  const guestTwo = testEmailAddress("team-guest-two");
  const warnings = silenceNativeWarnings();
  try {
    await showTeamTable(checkout);
    await fill(guestEmail(1), guestOne);
    await press(m.booking_office_person_remove_you({}, language));
    expect(button(m.booking_continue({}, language))?.disabled).toBe(true);
    await press(m.booking_team_table_add_person({}, language));
    await fill(guestEmail(2), guestTwo);
    await press(m.booking_continue({}, language));
    expect(
      button(m.booking_team_table_access_acknowledge({}, language))
    ).toBeUndefined();
    expect(checkout.registry.get(checkoutRequestAtom)).toMatchObject({
      _tag: "Some",
      value: {
        people: { contactAttends: false, invitees: [guestOne, guestTwo] },
      },
    });
    await showTeamTable(checkout, { checkingOut: true });
    await press(m.booking_details_continue({}, language));
    await waitFor(
      () =>
        root.container().textContent?.includes(emailWithBreak(guestOne)) ||
        undefined,
      "guest in checkout review"
    );
    expect(root.container().textContent).toContain("Alex Sample");
  } finally {
    await root.render(null);
    checkout.dispose();
    warnings.mockRestore();
  }
});

test("Team Table restart refreshes the concrete availability and quote from shared caches", async () => {
  const checkout = await makeFakeCheckout();
  checkout.booking.tableSeats = [4];
  const warnings = silenceNativeWarnings();
  const ready = () =>
    button(m.booking_continue({}, language))?.disabled === false || undefined;
  try {
    await showTeamTable(checkout);
    await fill(guestEmail(1), testEmailAddress("restart-guest"));
    await waitFor(ready, "initial quote");
    await root.render(null);
    const before = checkout.workspace.calls.length;
    await showTeamTable(checkout, { restarting: true });
    await fill(guestEmail(1), testEmailAddress("restart-guest"));
    await waitFor(
      () =>
        checkout.workspace.calls.slice(before).includes("getQuote") ||
        undefined,
      "fresh quote after restart"
    );
    await waitFor(ready, "continue after a fresh quote");
    expect(checkout.workspace.calls.slice(before)).toEqual(
      expect.arrayContaining(["getAvailability", "getSlots", "getQuote"])
    );
  } finally {
    await root.render(null);
    checkout.dispose();
    warnings.mockRestore();
  }
});

test("a Team Table quote that loses its slot refreshes the shown times", async () => {
  const checkout = await makeFakeCheckout();
  checkout.booking.tableSeats = [4];
  const warnings = silenceNativeWarnings();
  try {
    await showTeamTable(checkout);
    await fill(guestEmail(1), testEmailAddress("slot-guest"));
    await waitFor(
      () => button(m.booking_team_table_start({}, language)),
      "initial slots"
    );
    checkout.booking.unavailableDates = [checkout.booking.dateIn(20)];
    await waitFor(
      () =>
        root
          .container()
          .textContent?.includes(m.booking_team_table_no_times({}, language)) ||
        undefined,
      "updated unavailable times"
    );
    expect(
      checkout.workspace.calls.filter((call) => call === "getSlots")
    ).toHaveLength(2);
    expect(button(m.booking_continue({}, language))?.disabled).toBe(true);
  } finally {
    await root.render(null);
    checkout.dispose();
    warnings.mockRestore();
  }
});

test("an expired hold keeps the review visible and offers the selection or Book", async () => {
  const checkout = await makeFakeCheckout();
  const guest = {
    name: "Casey Guest",
    email: testEmailAddress("guest"),
    phone: "+420600000321",
  };
  const guestFields = [
    [m.booking_details_their_name({}, language), guest.name],
    [m.booking_details_their_email({}, language), guest.email],
    [m.booking_details_their_phone({}, language), guest.phone],
  ] as const;
  // As in the book stack, the selection stays mounted under checkout.
  const show = (href: string) => {
    const checkingOut = href === "/book/checkout";
    const choosing = href === "/book";
    return root.render(
      <RegistryContext.Provider value={checkout.registry}>
        <AppLocaleProvider locale={language.locale}>
          <ToastProvider>
            {choosing ? (
              <Book />
            ) : (
              <section hidden={checkingOut} aria-label="Selection">
                <RouteContext.Provider
                  value={{
                    focused: !checkingOut,
                    search: href.split("?")[1] ?? "",
                  }}
                >
                  <Cowork />
                </RouteContext.Provider>
              </section>
            )}
            {checkingOut && (
              <section aria-label="Checkout">
                <Checkout />
              </section>
            )}
          </ToastProvider>
        </AppLocaleProvider>
      </RegistryContext.Provider>
    );
  };
  const checkoutContent = () =>
    root.container().querySelector('[aria-label="Checkout"]');
  const dialog = () =>
    checkoutContent()?.querySelector<HTMLElement>('[role="alertdialog"]') ??
    null;
  const selection = () =>
    root.container().querySelector<HTMLElement>('[aria-label="Selection"]');

  const openCheckout = async () => {
    const previousPushes = router.push.mock.calls.length;
    await press(
      m.booking_continue({}, language),
      await waitFor(selection, "selection")
    );
    expect(router.push.mock.calls.slice(previousPushes)).toEqual([
      ["/book/checkout"],
    ]);
    await show("/book/checkout");
  };
  const expireOnReview = async () => {
    await press(m.booking_details_continue({}, language));
    const progress = m.booking_steps_progress(
      { current: "3", total: "3", step: m.booking_steps_pay({}, language) },
      language
    );
    const review = () =>
      checkoutContent()?.querySelector(
        `[role="group"][aria-label="${progress}"]`
      );
    await waitFor(review, "review step");
    expect(checkoutContent()?.textContent).toContain(guest.name);
    expect(dialog()).toBeNull();
    const departures = router.dismissTo.mock.calls.length;
    const pushes = router.push.mock.calls.length;
    const [orderId] = checkout.registry.get(openOrdersAtom).keys();
    if (orderId === undefined) throw new Error("expected a held order");
    const endedAt = new Date(
      checkout.booking.now().getTime() + fakeHoldDuration
    );
    checkout.booking.now = () => endedAt;
    await act(() => checkout.adjust(fakeHoldDuration));
    // At zero the review waits for the server, which still has the order.
    await waitFor(
      () =>
        checkoutContent()?.textContent?.includes(
          m.booking_review_hold_checking({}, language)
        ) || undefined,
      "the hold being checked"
    );
    expect(dialog()).toBeNull();
    checkout.workspace.setOrderStatus(
      CustomerReservationOrderId.make(orderId),
      "cancelled"
    );
    await act(() => checkout.adjust("10 seconds"));
    const overReview = await waitFor(dialog, "hold-ended dialog");
    expect(router.dismissTo).toHaveBeenCalledTimes(departures);
    expect(router.push).toHaveBeenCalledTimes(pushes);
    expect(review()).toBeTruthy();
    expect(checkoutContent()?.textContent).toContain(guest.name);
    return overReview;
  };

  const warnings = silenceNativeWarnings();
  try {
    await show("/book/cowork");
    const calendar = await waitFor(
      () =>
        selection()?.querySelector(
          `[role="group"][aria-label="${m.booking_date_heading({}, language)}"]`
        ),
      "booking calendar"
    );
    const availableDay = () =>
      calendar.querySelector<HTMLButtonElement>(
        `button[data-native-selected=false]:not(:disabled):not([aria-label$=", ${m.booking_calendar_today_day({}, language)}"])`
      );
    if (availableDay() === null) {
      await press(m.booking_calendar_next_month({}, language), calendar);
    }
    const day = await waitFor(availableDay, "an available day");
    const date = day.getAttribute("aria-label");
    await act(async () => day.click());
    await press("Coffee");
    await openCheckout();

    await press(m.booking_details_who_someone_else({}, language));
    for (const [label, value] of guestFields) await fill(label, value);
    await press(
      m.booking_hold_ended_check_date({}, language),
      await expireOnReview()
    );
    expect(router.dismissTo).toHaveBeenLastCalledWith(
      "/book/cowork?restart=hold_expired"
    );
    await show("/book/cowork?restart=hold_expired");
    const keptSelection = await waitFor(selection, "selection after expiry");
    expect(
      keptSelection
        .querySelector(`button[aria-label="${date}"]`)
        ?.getAttribute("data-native-selected")
    ).toBe("true");
    expect(
      button("Coffee", keptSelection)?.getAttribute("data-native-checked")
    ).toBe("true");

    await openCheckout();
    for (const [label, value] of guestFields) {
      expect((await waitFor(() => field(label), label)).value).toBe(value);
    }
    await press(
      m.booking_hold_ended_leave({}, language),
      await expireOnReview()
    );
    expect(router.dismissTo).toHaveBeenLastCalledWith("/book");
    await show("/book");
    await waitFor(
      () =>
        root
          .container()
          .querySelector(
            `[role="radiogroup"][aria-label="${m.booking_browse_date_label({}, language)}"]`
          ),
      "Book tab space chooser"
    );
    expect(checkout.registry.get(detailsDraftAtom)).toMatchObject({
      _tag: "Some",
      value: { bookingFor: "someone-else", someoneElse: guest },
    });
  } finally {
    await root.render(null);
    checkout.dispose();
    warnings.mockRestore();
  }
});

test("Team Table keeps a guest seat, omits their typed address and explains access through review", async () => {
  const checkout = await makeFakeCheckout();
  checkout.booking.tableSeats = [4];
  const warnings = silenceNativeWarnings();
  const toggle = m.booking_team_table_needs_pin({}, language);
  const next = m.booking_continue({}, language);
  const note = m.booking_team_table_unemailed_note({ count: 1 }, language);
  try {
    await showTeamTable(checkout);
    expect(button(toggle)?.getAttribute("data-native-checked")).toBe("true");
    const malformed = `bad..${testEmailAddress("guest")}`;
    await fill(guestEmail(1), malformed);
    expect(button(next)?.disabled).toBe(true);
    await press(toggle);
    expect(field(guestEmail(1))).toBeNull();
    await press(toggle);
    expect(field(guestEmail(1))?.value).toBe(malformed);
    expect(button(next)?.disabled).toBe(true);
    expect(root.container().textContent).toContain(
      m.booking_office_person_email_invalid({}, language)
    );
    await fill(guestEmail(1), testEmailAddress("excluded"));
    await press(toggle);
    await press(next);
    expect(root.container().textContent).toContain(note);
    await press(m.booking_team_table_access_acknowledge({}, language));
    expect(checkout.registry.get(checkoutRequestAtom)).toMatchObject({
      _tag: "Some",
      value: {
        selection: { family: "table", seats: 2 },
        people: { contactAttends: true, invitees: [] },
      },
    });
    await showTeamTable(checkout, { checkingOut: true });
    await press(m.booking_details_continue({}, language));
    await waitFor(
      () => root.container().textContent?.includes(note) || undefined,
      "guest access reminder in review"
    );
    expect(root.container().textContent).not.toContain(
      m.booking_review_people_pin_note({}, language)
    );
  } finally {
    await root.render(null);
    checkout.dispose();
    warnings.mockRestore();
  }
});

test("a mixed Team Table party keeps its quote and restores the saved guests on restart", async () => {
  const checkout = await makeFakeCheckout();
  checkout.booking.tableSeats = [4];
  const warnings = silenceNativeWarnings();
  const invited = testEmailAddress("invited");
  const toggle = m.booking_team_table_needs_pin({}, language);
  const next = m.booking_continue({}, language);
  try {
    await showTeamTable(checkout, { seats: 3 });
    await fill(guestEmail(2), invited);
    await fill(guestEmail(1), invited.toUpperCase());
    expect(root.container().textContent).toContain(
      m.reservations_table_invitee_duplicate({}, language)
    );
    await press(toggle);
    await waitFor(
      () => button(next)?.disabled === false || undefined,
      "mixed party quote"
    );
    const calls = checkout.workspace.calls.filter(
      (c) => c === "getQuote"
    ).length;
    await press(toggle);
    expect(button(next)?.disabled).toBe(true);
    await press(toggle);
    await press(next);
    await press(m.booking_team_table_access_acknowledge({}, language));
    expect(
      checkout.workspace.calls.filter((c) => c === "getQuote")
    ).toHaveLength(calls);
    expect(checkout.registry.get(checkoutRequestAtom)).toMatchObject({
      _tag: "Some",
      value: {
        selection: { family: "table", seats: 3 },
        people: { contactAttends: true, invitees: [invited] },
      },
    });
    await root.render(null);
    await showTeamTable(checkout, { restarting: true });
    await waitFor(
      () => field(guestEmail(1))?.value === invited || undefined,
      "restored invited address"
    );
    expect(field(guestEmail(2))).toBeNull();
    expect(
      root.container().querySelectorAll('[data-native-checked="true"]')
    ).toHaveLength(1);
    await waitFor(
      () => button(next)?.disabled === false || undefined,
      "restored quote"
    );
  } finally {
    await root.render(null);
    checkout.dispose();
    warnings.mockRestore();
  }
});

test("two unchecked guests require an explicit acknowledgment and Back preserves the selection", async () => {
  const checkout = await makeFakeCheckout();
  checkout.booking.tableSeats = [4];
  const warnings = silenceNativeWarnings();
  try {
    await showTeamTable(checkout, { seats: 3 });
    await waitFor(() => field(guestEmail(2)), "second guest");
    const boxes = Array.from(
      root
        .container()
        .querySelectorAll<HTMLButtonElement>('button[role="checkbox"]')
    );
    expect(boxes.map((box) => box.getAttribute("data-native-checked"))).toEqual(
      ["true", "true"]
    );
    for (const box of boxes) await act(async () => box.click());
    const next = m.booking_continue({}, language);
    await press(next);
    expect(root.container().textContent).toContain(
      m.booking_team_table_unemailed_note({ count: 2 }, language)
    );
    await press(m.navigation_back({}, language));
    expect(checkout.registry.get(checkoutRequestAtom)._tag).toBe("None");
    expect(field(guestEmail(1))).toBeNull();
    expect(field(guestEmail(2))).toBeNull();
    await press(next);
    await press(m.booking_team_table_access_acknowledge({}, language));
    expect(checkout.registry.get(checkoutRequestAtom)).toMatchObject({
      _tag: "Some",
      value: {
        selection: { seats: 3 },
        people: { contactAttends: true, invitees: [] },
      },
    });
  } finally {
    await root.render(null);
    checkout.dispose();
    warnings.mockRestore();
  }
});
