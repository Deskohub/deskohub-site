import { describe, expect, mock, spyOn, test } from "bun:test";
import { RegistryProvider } from "@effect/atom-react";
import { DateTime, Duration, Option } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { isValidElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AsyncView } from "../../customer-api/async-view";
import {
  accountAtom,
  customerDataLayer,
} from "../../customer-api/customer-data-runtime";
import {
  fakeCustomerDataLayer,
  makeFakeDevice,
} from "../../customer-api/testing/fake-customer-data";
import { FakeWorkspace } from "../../customer-api/testing/fake-workspace";
import {
  sampleOfficePeopleReservation,
  sampleOrderIds,
  sampleWorkspaceData,
} from "../../customer-api/testing/sample-fixtures";
import { AppLocaleProvider } from "../../i18n/locale-context";
import { m } from "../../i18n/messages";
import { formatMoney } from "../../i18n/money-format";
import { expoRouterStandIn } from "../../testing/expo-router-stand-in";
import { PersonRow } from "../../ui/person-row";
import {
  elementTree,
  find,
  findAll,
  hostTree,
  textOf,
} from "../../ui/testing/element-tree";
import { dateTileParts } from "./booking-time";
import { orderStatusAtoms } from "./order-status-state";
import { reservationGroups } from "./reservation-list-model";
import { reservationsListAtom } from "./reservations-list-state";
import type { StatusRefreshState } from "./status-refresh";
import { AutomaticRefresh, type StatusVisit } from "./status-refresh-rules";

// The stand-in's focus effect never runs the screen's callback, so the
// screen stays unfocused and its first status read hasn't started.
mock.module("expo-router", () => expoRouterStandIn());
// Contact us only needs the origin, not the native auth client.
mock.module("../../auth/auth-client", () => ({
  apiOrigin: "https://workspace.test",
}));

const { OrderStatusScreen } = await import("./order-status-screen");
const { BookingTicketSkeleton } = await import("./booking-ticket");
const { OrderPeopleSection } = await import("./order-people-section");
const { ScrollScreen } = await import("../../ui/scroll-screen");
const { ToastProvider } = await import("../../ui/toast");

/**
 * The screen's first paint, before its first status read has answered: the
 * markup a static render produces, with host components as their names.
 */
const withoutNativeWarnings = <A,>(render: () => A) => {
  // React DOM warns about the React Native host names and props it renders.
  const { error } = console;
  const warnings = spyOn(console, "error").mockImplementation((...args) => {
    if (
      !/incorrect casing|does not recognize the|non-boolean attribute/.test(
        String(args[0])
      )
    )
      error(...args);
  });
  try {
    return render();
  } finally {
    warnings.mockRestore();
  }
};

const firstPaint = (visit: StatusVisit) =>
  withoutNativeWarnings(() =>
    renderToStaticMarkup(
      withCustomerData(
        <OrderStatusScreen orderId={sampleOrderIds.pending} visit={visit} />
      )
    )
  );

/** `screen` under the locale and the fake customer data it reads. */
const withCustomerData = (screen: ReactElement, state?: StatusRefreshState) => (
  <AppLocaleProvider locale="cs-CZ">
    <RegistryProvider
      initialValues={[
        Atom.initialValue(
          customerDataLayer,
          fakeCustomerDataLayer({
            workspace: FakeWorkspace.forKind("linked"),
            device: makeFakeDevice(),
          })
        ),
        ...(state
          ? [
              Atom.initialValue(
                orderStatusAtoms.status(state.order.orderId),
                AsyncResult.success(state)
              ),
            ]
          : []),
      ]}
    >
      {screen}
    </RegistryProvider>
  </AppLocaleProvider>
);

/** What the screen shows while its first read is under way. */
const loadingContent = (visit: StatusVisit) => {
  const screen = elementTree(
    OrderStatusScreen,
    { orderId: sampleOrderIds.pending, visit },
    withCustomerData
  );
  return find(screen, AsyncView)?.props.loading;
};

const headings = (markup: string) =>
  [...markup.matchAll(/<Text[^>]*role="heading"[^>]*>([^<]*)<\/Text>/g)].map(
    (match) => match[1]
  );

const progressBars = (markup: string) =>
  [...markup.matchAll(/<View[^>]*role="progressbar"[^>]*>/g)].length;

// The deep-link return from payment opened on a lone spinner, which read as
// a blank screen until the first read answered (#1131). The screen opens on
// the booking ticket's skeleton instead, in its final layout, with no
// headline (#1235).
describe("the booking view before its first read answers", () => {
  for (const visit of ["after-payment", "normal"] as const) {
    test(`shows one labelled skeleton and no headline (${visit})`, () => {
      const markup = firstPaint(visit);
      expect(headings(markup)).toEqual([]);
      expect(progressBars(markup)).toBe(1);
      const loading = loadingContent(visit);
      expect(isValidElement(loading) && loading.type).toBe(
        BookingTicketSkeleton
      );
    });

    // Every action is a Pressable host, so none may be in the markup.
    test(`offers no action yet (${visit})`, () => {
      expect(firstPaint(visit)).not.toMatch(/<Pressable\b/);
    });
  }
});

test("the attending contact uses the booked-for customer only after history answers", () => {
  const now = new Date();
  const sample = sampleWorkspaceData("linked", now);
  const order = sample.orders.get(sampleOrderIds.officePeople)?.state;
  const people = order?.people;
  if (!order || !people?.contactAttends) {
    throw new Error("Expected an office order with an attending contact");
  }
  const customer = "Morgan Example";
  const at = DateTime.makeUnsafe(now);
  const inviteeNames = people.invitees.map(() => undefined);
  const reservation = sampleOfficePeopleReservation(now);
  const rows = (saved: boolean) => {
    const history = {
      ...sample.history,
      current: [
        saved
          ? reservation
          : {
              ...reservation,
              party: { kind: "booked-for" as const, customerName: customer },
            },
      ],
    };
    const list = {
      groups: reservationGroups(history, at),
      savedAt: saved ? Option.some(at) : Option.none(),
    };
    const tree = withoutNativeWarnings(() =>
      elementTree(
        OrderPeopleSection,
        {
          order,
          people,
          refreshing: false,
          onTeamTableChanged: () => undefined,
        },
        (node) => (
          <AppLocaleProvider locale="en-US">
            <RegistryProvider
              initialValues={[
                Atom.initialValue(
                  accountAtom,
                  AsyncResult.success(sample.account)
                ),
                Atom.initialValue(
                  reservationsListAtom,
                  AsyncResult.success(list)
                ),
              ]}
            >
              <ToastProvider>{node}</ToastProvider>
            </RegistryProvider>
          </AppLocaleProvider>
        )
      )
    );
    return findAll(tree, PersonRow).map(({ props }) => props.name);
  };

  expect(rows(true)).toEqual(inviteeNames);
  expect(rows(false)).toEqual([customer, ...inviteeNames]);
});

test.each(["pending", "paid"] as const)(
  "the opened Czech reservation shows cancellation with payment %s",
  (paymentStatus) => {
    const locale = "cs-CZ";
    const state: StatusRefreshState = {
      order: {
        orderId: sampleOrderIds.pending,
        kind: "cowork",
        status: "cancelled",
        reservationCancelled: true,
        paymentStatus,
        fulfillmentStatus: "not_started",
        startsAt: "2099-06-20T08:00:00Z",
        endsAt: "2099-06-20T16:00:00Z",
        bookedSelection: {
          selection: {
            family: "cowork",
            date: "2099-06-20",
            tier: "open-space",
          },
        },
      },
      reading: false,
      automatic: AutomaticRefresh.Stopped({ reason: "settled" }),
      attempt: 0,
      failure: Option.none(),
    };
    const tree = hostTree(
      <OrderStatusScreen orderId={state.order.orderId} visit="normal" />,
      (screen) => withCustomerData(screen, state)
    );
    const labels = findAll(tree, "Text").map(textOf);

    expect(labels).toContain(m.reservationStatusCancelled({}, { locale }));
    expect(labels).toContain(m.reservations_book_again({}, { locale }));
    expect(labels).not.toContain(
      m.reservations_step_awaiting_payment({}, { locale })
    );
    expect(labels).not.toContain(m.booking_checkout_retry_pay({}, { locale }));
    expect(labels).not.toContain(m.reservationShowPinCode({}, { locale }));
    expect(labels).not.toContain(
      m.reservations_add_to_calendar({}, { locale })
    );
    expect(labels.includes(m.reservations_invoice_row({}, { locale }))).toBe(
      paymentStatus === "paid"
    );
    expect(labels.includes(m.reservations_invoice_manage({}, { locale }))).toBe(
      paymentStatus === "paid"
    );
  }
);

test.each([true, false])(
  "keeps the scroll view's refresh control so a read never rebuilds the form (reading: %s)",
  (reading) => {
    const order = sampleWorkspaceData("linked", new Date()).orders.get(
      sampleOrderIds.teamTable
    )?.teamTable;
    if (order === undefined) throw new Error("Expected the sample Team Table");
    const state: StatusRefreshState = {
      order,
      reading,
      automatic: AutomaticRefresh.Stopped({ reason: "settled" }),
      attempt: 0,
      failure: Option.none(),
    };
    const tree = elementTree(
      OrderStatusScreen,
      { orderId: order.orderId, visit: "normal" },
      (screen) => withCustomerData(screen, state)
    );
    expect(find(tree, ScrollScreen)?.props.onRefresh).toBeFunction();
  }
);

test("offers payment retry for a Team Table without a legacy booked selection", () => {
  const state: StatusRefreshState = {
    order: {
      orderId: sampleOrderIds.teamTable,
      kind: "table",
      status: "payment_failed",
      paymentStatus: "failed",
      fulfillmentStatus: "not_started",
      startsAt: "2099-06-20T08:00:00Z",
      endsAt: "2099-06-20T09:15:00Z",
      product: { kind: "table", seats: 4, durationMinutes: 75 },
    },
    reading: false,
    automatic: AutomaticRefresh.Stopped({ reason: "settled" }),
    attempt: 0,
    failure: Option.none(),
  };
  const tree = hostTree(
    <OrderStatusScreen orderId={state.order.orderId} visit="normal" />,
    (screen) => withCustomerData(screen, state)
  );
  expect(findAll(tree, "Text").map(textOf)).toContain(
    m.booking_checkout_retry_pay({}, { locale: "cs-CZ" })
  );
});

test.each([
  ["fulfilled", true, true],
  ["cancelled", false, false],
  ["cancelled", undefined, false],
] as const)(
  "only shows Resend when the office is eligible (%s, %s)",
  (status, resendable, offersResend) => {
    const locale = "cs-CZ";
    const order = sampleWorkspaceData("linked", new Date()).orders.get(
      sampleOrderIds.officePeople
    )?.state;
    if (!order?.people) throw new Error("Expected a paid office with people");
    const state: StatusRefreshState = {
      order: {
        ...order,
        status,
        ...(status === "cancelled" && { reservationCancelled: true }),
        people: {
          contactAttends: order.people.contactAttends,
          invitees: order.people.invitees,
          ...(resendable !== undefined && { resendable }),
        },
      },
      reading: false,
      automatic: AutomaticRefresh.Stopped({ reason: "settled" }),
      attempt: 0,
      failure: Option.none(),
    };
    const tree = hostTree(
      <OrderStatusScreen orderId={order.orderId} visit="normal" />,
      (screen) =>
        withCustomerData(<ToastProvider>{screen}</ToastProvider>, state)
    );
    const labels = findAll(tree, "Text").map(textOf);
    expect(labels.includes(m.reservations_people_resend({}, { locale }))).toBe(
      offersResend
    );
    expect(labels.join(" ")).toContain(
      order.people.invitees[0]!.email.split("@")[0]!
    );
  }
);

describe("confirmed card decline on a shared payment window", () => {
  const locale = "cs-CZ";
  const total = { value: 53_000, exponent: 2, currency: "CZK" };
  const formattedTotal = formatMoney(total, locale);
  const pending = {
    status: "pending",
    paymentStatus: "pending",
    fulfillmentStatus: "not_started",
    cardDeclined: true,
    startsAt: "2099-06-20T08:00:00Z",
    endsAt: "2099-06-20T16:00:00Z",
    total,
  } as const;

  const cowork = {
    ...pending,
    orderId: sampleOrderIds.pending,
    kind: "cowork",
    bookedSelection: {
      selection: { family: "cowork", date: "2099-06-20", tier: "open-space" },
    },
  } as const;

  const table = {
    ...pending,
    orderId: sampleOrderIds.teamTable,
    kind: "table",
    endsAt: "2099-06-20T09:15:00Z",
    product: { kind: "table", seats: 4, durationMinutes: 75 },
  } as const;

  const labelsFor = (order: StatusRefreshState["order"], exhausted = false) => {
    const pending =
      order.status === "pending" || order.status === "payment_pending_delayed";
    const reason = exhausted ? "exhausted" : "settled";
    const state: StatusRefreshState = {
      order,
      reading: false,
      attempt: 0,
      failure: Option.none(),
      automatic:
        pending && !exhausted
          ? AutomaticRefresh.After({ delay: Duration.seconds(10) })
          : AutomaticRefresh.Stopped({ reason }),
    };
    const tree = hostTree(
      <OrderStatusScreen orderId={order.orderId} visit="normal" />,
      (screen) => withCustomerData(screen, state)
    );
    return findAll(tree, "Text").map(textOf);
  };
  const declined = m.reservations_reason_card_declined({}, { locale });
  const waiting = m.reservations_step_payment_card_declined({}, { locale });
  const unconfirmed = m.reservations_step_payment_card_declined_unconfirmed(
    {},
    { locale }
  );
  const check = m.reservations_check_again({}, { locale });

  test.each([cowork, table])(
    "shows the declined attempt and original price on a pending $kind ticket",
    (order) => {
      for (const status of ["pending", "payment_pending_delayed"] as const) {
        const labels = labelsFor({ ...order, status });
        const date = dateTileParts(DateTime.makeUnsafe(order.startsAt), locale);
        for (const field of [declined, formattedTotal, date.day, date.month])
          expect(labels).toContain(field);
        for (const field of [
          m.reservations_price_not_charged(
            { price: formattedTotal },
            { locale }
          ),
          m.reservations_price_paid({ price: formattedTotal }, { locale }),
          m.booking_checkout_payment_reopen({}, { locale }),
          m.booking_checkout_retry_pay({}, { locale }),
          m.reservations_book_again({}, { locale }),
          m.reservationShowPinCode({}, { locale }),
          m.reservationStatusConfirmed({}, { locale }),
          m.reservations_badge_not_booked({}, { locale }),
          m.reservations_step_payment_unconfirmed({}, { locale }),
        ])
          expect(labels).not.toContain(field);
        expect(labels.join(" ")).not.toMatch(/\bQR\b/i);
        if (status === "pending") {
          expect(labels).toContain(m.reservationStatusPending({}, { locale }));
          expect(labels).toContain(
            m.reservations_step_awaiting_payment({}, { locale })
          );
          expect(labels).toContain(waiting);
          expect(labels).not.toContain(check);
        } else {
          expect(labels).toContain(
            m.reservationStatusAttention({}, { locale })
          );
          expect(labels).toContain(unconfirmed);
          expect(labels).not.toContain(check);
          expect(labelsFor({ ...order, status }, true)).toContain(check);
          expect(labels).toContain(m.reservations_contact({}, { locale }));
        }
      }
    }
  );

  test("requires a declined attempt, gives terminal outcomes precedence, and keeps normal retry", () => {
    for (const order of [
      { ...cowork, cardDeclined: undefined },
      {
        ...cowork,
        status: "fulfilled",
        paymentStatus: "paid",
        fulfillmentStatus: "fulfilled",
      },
      { ...cowork, status: "late_payment_review", paymentStatus: "paid" },
      { ...cowork, status: "payment_failed", paymentStatus: "failed" },
      { ...cowork, reservationCancelled: true },
      {
        ...cowork,
        withdrawal: {
          submittedAt: "2099-06-19T08:00:00Z",
          refundAmount: total,
        },
      },
    ] as const) {
      const labels = labelsFor(order);
      for (const field of [declined, waiting, unconfirmed])
        expect(labels).not.toContain(field);
      if (order.status === "payment_failed")
        expect(labels).toContain(m.booking_checkout_retry_pay({}, { locale }));
      if ("withdrawal" in order || "reservationCancelled" in order)
        expect(labels).toContain(m.reservationStatusCancelled({}, { locale }));
    }
  });
});
