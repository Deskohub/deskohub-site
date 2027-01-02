import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import {
  CustomerCheckoutDetailsInvalid,
  type CustomerOffering,
  type CustomerOrderStatus,
  type CustomerReservationHistory,
  CustomerReservationOrderId,
} from "@deskohub/workspace-customer-api";
import { Clock, Deferred, Effect, Exit, Option } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import {
  focusGained,
  orderStatusAtoms,
} from "../../account/reservations/order-status-state";
import {
  reservationHistoryAtom,
  reservationsListAtom,
} from "../../account/reservations/reservations-list-state";
import { analytics } from "../../analytics/analytics";
import {
  AccountReadBudget,
  automaticRefreshReserve,
} from "../../customer-api/account-read-budget";
import {
  AccountScopedStorage,
  accountStorageKey,
} from "../../customer-api/account-scoped-storage";
import { CustomerApi } from "../../customer-api/customer-api.service";
import { fakeWorkspaceOrigin } from "../../customer-api/testing/fake-workspace";
import { expoRouterStandIn } from "../../testing/expo-router-stand-in";
import { visitsAt } from "../../today/visits";
import { bookingOverviewOf } from "../checkout-screen/booking-overview";
import {
  type PaymentBrowserResult,
  PaymentBrowserUnavailable,
} from "../payment-browser.service";
import { RememberedReferralUpdate } from "../remembered-referral";
import {
  RememberedReferralCode,
  rememberedReferralStorageName,
} from "../remembered-referral.service";
import { pragueMidnight } from "../selection/prague-date";
import {
  fakeBookingCodes,
  fakeHoldDuration,
} from "../testing/fake-booking-api";
import {
  type FakeCheckout,
  makeFakeCheckout,
  sampleCheckoutDetails,
  waitForValue,
} from "../testing/fake-checkout";
import { completeFakePayment } from "../testing/fake-payment-gateway";
import {
  pricedLines,
  sampleOfferings,
  samplePrices,
  sampleSummary,
  withReservedDeskOvernightStay,
} from "../testing/sample-booking-catalog";
import {
  type CheckoutRequest,
  checkoutController,
  checkoutFlowAtom,
  checkoutOvernightStay,
  holdClockInterval,
  type RunningCheckout,
} from "./checkout-flow";
import { checkoutRequestAtom } from "./checkout-request";
import { CheckoutEvent, type CheckoutState } from "./checkout-state";
import { OpenOrder, openOrdersAtom, withoutOrder } from "./open-orders";

mock.module("expo-router", () => expoRouterStandIn());

const { refreshOnReturnAtom } = await import(
  "../../account/reservations/refresh-on-return"
);

const harnesses: FakeCheckout[] = [];
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  for (const created of harnesses.splice(0)) created.dispose();
});

/**
 * Mounts a flow after `arrange` and returns the screen's handle on it,
 * with the screen in view until the test moves it with `setFocused`.
 */
const startFlow = async (
  arrange: (checkout: FakeCheckout) => Promise<void> = async () => undefined,
  buildRequest: (checkout: FakeCheckout) => CheckoutRequest = (checkout) =>
    checkout.request()
) => {
  const checkout = await makeFakeCheckout();
  harnesses.push(checkout);
  await arrange(checkout);
  const focus = Atom.make(true);
  const setFocused = (focused: boolean) =>
    checkout.registry.set(focus, focused);
  // What the navigation says right now, ahead of the render.
  let inViewNow = true;
  const setInViewNow = (focused: boolean) => {
    inViewNow = focused;
  };
  const atom = checkoutFlowAtom(buildRequest(checkout), focus, () => inViewNow);
  const unmount = checkout.registry.mount(atom);
  cleanups.push(unmount);
  const controller = () => checkoutController(checkout.registry.get(atom));
  const until = (matches: (flow: RunningCheckout) => boolean) =>
    waitForValue(checkout.registry, atom, matches);
  const untilState = <Tag extends CheckoutState["_tag"]>(tag: Tag) =>
    until(({ state }) => state._tag === tag).then(
      ({ state }) => state as Extract<CheckoutState, { readonly _tag: Tag }>
    );
  return {
    checkout,
    atom,
    unmount,
    controller,
    until,
    untilState,
    setFocused,
    setInViewNow,
  };
};

type Flow = Awaited<ReturnType<typeof startFlow>>;

/** The handle on a checkout that the helpers below drive. */
type Screen = Pick<Flow, "checkout" | "controller" | "until">;

/** Opens the checkout of `request` once more, as a new screen would. */
const openAgain = (checkout: FakeCheckout, request: CheckoutRequest) => {
  const atom = checkoutFlowAtom(request);
  const unmount = checkout.registry.mount(atom);
  cleanups.push(unmount);
  return {
    checkout,
    atom,
    unmount,
    controller: () => checkoutController(checkout.registry.get(atom)),
    until: (matches: (flow: RunningCheckout) => boolean) =>
      waitForValue(checkout.registry, atom, matches),
  };
};

/** The bookings that can still be paid, each at its signed review. */
const heldReviews = ({ registry }: FakeCheckout) =>
  [...registry.get(openOrdersAtom).values()].flatMap((order) =>
    OpenOrder.$is("Held")(order)
      ? Option.toArray(order.review).map((review) => ({
          request: order.request,
          review,
        }))
      : []
  );

/** The one booking held unpaid; fails unless there is exactly one. */
const onlyHeld = (checkout: FakeCheckout) => {
  const [held, ...others] = heldReviews(checkout);
  if (held === undefined || others.length > 0) {
    throw new Error("expected one held booking");
  }
  return held;
};

/** Holds the selection and waits for the review with its documents. */
const toReview = async (flow: Screen) => {
  await flow.until(({ state }) => state._tag === "Details");
  flow.controller().continueWith(sampleCheckoutDetails);
  return flow.until(
    ({ state }) => state._tag === "Review" && state.legal._tag === "Loaded"
  );
};

/** Runs the held order's time out on both clocks; the server then has it as `status`. */
const runOutHold = async (flow: Flow, status: CustomerOrderStatus) => {
  const { booking, workspace } = flow.checkout;
  const { state } = await flow.until(({ state }) => state._tag === "Review");
  if (state._tag !== "Review") throw new Error("expected a review");
  const endedAt = new Date(booking.now().getTime() + fakeHoldDuration);
  booking.now = () => endedAt;
  workspace.setOrderStatus(
    CustomerReservationOrderId.make(state.checkout.orderId),
    status
  );
  await flow.checkout.adjust(fakeHoldDuration);
};

/** Ticks the checkbox and pays. */
const pay = async (flow: Screen) => {
  flow.controller().send(CheckoutEvent.ToggleConsent({ accepted: true }));
  await flow.until(
    ({ state }) => state._tag === "Review" && Option.isSome(state.consent)
  );
  flow.controller().send(CheckoutEvent.Pay());
};

/**
 * Gives the flow a turn, for checks that something did not happen; a check
 * that something did happen waits for it instead.
 */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Several turns, for work that takes a few steps before it could be seen. */
const settleAll = async () => {
  for (let turn = 0; turn < 10; turn += 1) await settle();
};

/**
 * Mounts the Reservations list's read, as the Reservations tab does, once
 * it has loaded; returns how many times it has read the history so far.
 */
const showReservations = async (checkout: FakeCheckout) => {
  cleanups.push(checkout.registry.mount(reservationHistoryAtom));
  await waitForValue(checkout.registry, reservationHistoryAtom, () => true);
  return () =>
    checkout.workspace.calls.filter((call) => call === "listReservations")
      .length;
};

/**
 * Resolves once the Reservations list has read the history `count` times:
 * each successful read ends in a new value of the list, which re-checks
 * `reads`.
 */
const untilReads = async (
  checkout: FakeCheckout,
  reads: () => number,
  count: number
) => {
  await waitForValue(
    checkout.registry,
    reservationHistoryAtom,
    () => reads() >= count
  );
  expect(reads()).toBe(count);
};

const rememberReferral = (checkout: FakeCheckout) =>
  checkout.inRuntime(
    Effect.flatMap(Effect.service(RememberedReferralCode), (remembered) =>
      remembered.remember(fakeBookingCodes.referral)
    )
  );

const referralKey = (checkout: FakeCheckout) =>
  accountStorageKey(rememberedReferralStorageName, {
    apiOrigin: fakeWorkspaceOrigin,
    accountId: checkout.workspace.data.accountId,
  });

describe("useCheckoutFlow's flow", () => {
  test("opens Details before sending a booking request", async () => {
    expect(checkoutController(AsyncResult.initial()).view).toEqual({
      _tag: "Starting",
    });

    const flow = await startFlow();
    const running = await flow.until(() => true);

    expect(running.state._tag).toBe("Details");
    expect(flow.checkout.booking.endpoints).toEqual([]);
    expect(flow.controller().view).toMatchObject({
      _tag: "Running",
      now: await flow.checkout.inRuntime(Clock.currentTimeMillis),
    });
  });

  test("books and pays: hold, documents, submit, payment page", async () => {
    const capture = spyOn(analytics, "capture").mockImplementation(
      () => undefined
    );
    cleanups.push(() => capture.mockRestore());
    const flow = await startFlow();
    // On web the payment page leaves the app, so the submission is reported
    // before it opens.
    let reportedBeforeOpening = false;
    flow.checkout.browser.answerWith(
      Effect.sync(() => {
        reportedBeforeOpening = capture.mock.calls.length === 1;
        return "returned" as const;
      })
    );

    const review = await toReview(flow);
    await pay(flow);
    const done = await flow.untilState("Done");

    const orderId =
      review.state._tag === "Review" ? review.state.checkout.orderId : "";
    expect(done.orderId).toBe(orderId);
    expect(flow.checkout.booking.endpoints).toEqual([
      "createCheckout",
      "listLegalDocuments",
      "submitCheckout",
    ]);
    expect(flow.checkout.booking.calls[0]).toMatchObject({
      input: {
        checkoutSessionId: "session-1",
        checkoutAttemptId: "attempt-1",
      },
    });
    expect(flow.checkout.browser.opened).toHaveLength(1);
    const [opened] = flow.checkout.browser.opened;
    if (opened === undefined) throw new Error("expected a payment page");
    expect(opened.returnUrl).toBe(
      `deskohub://reservations/${orderId}?after=payment`
    );
    expect(completeFakePayment(opened.paymentUrl)).toBe(true);
    const status = await flow.checkout.inRuntime(
      Effect.flatMap(Effect.service(CustomerApi), (api) =>
        api.reservations.getReservationStatus({
          params: { orderId: CustomerReservationOrderId.make(orderId) },
        })
      )
    );
    expect(status).toMatchObject({ orderId, paymentStatus: "paid" });
    expect(capture).toHaveBeenCalledWith({
      name: "booking submitted",
      properties: { reservation_kind: "cowork" },
    });
    expect(reportedBeforeOpening).toBe(true);
  });

  test("redeems the selected Entry pack on the booking checkout path", async () => {
    const funding = {
      kind: "entry" as const,
      passId: "642ef6b9-48aa-495f-83a8-9a53f4791692",
    };
    const flow = await startFlow(undefined, (checkout) =>
      checkout.request({
        family: "cowork",
        tier: "open-space",
        date: checkout.booking.dateIn(20),
        coffee: false,
        funding,
      })
    );
    await toReview(flow);
    await pay(flow);
    await flow.untilState("Done");

    const create = flow.checkout.booking.calls.find(
      (call) => call.endpoint === "createCheckout"
    );
    expect(create?.input.selection.funding).toEqual(funding);
    expect(flow.checkout.browser.opened).toEqual([]);
  });

  test.each([
    {
      selection: { tier: "open-space", coffee: true } as const,
      crowns: samplePrices.coffee,
    },
    {
      selection: { tier: "reserved-desk", monitorOption: "2x27-qhd" } as const,
      crowns: samplePrices.workstation,
    },
  ])(
    "retains Entry pack funding while charging for the selected add-on",
    async ({ selection, crowns }) => {
      const funding = {
        kind: "entry" as const,
        passId: "642ef6b9-48aa-495f-83a8-9a53f4791692",
      };
      const flow = await startFlow(undefined, (checkout) =>
        checkout.request({
          family: "cowork",
          date: checkout.booking.dateIn(20),
          ...selection,
          funding,
        })
      );
      await toReview(flow);
      const review = await flow.untilState("Review");
      expect(review.checkout.summary.total.value).toBe(crowns * 100);
      flow
        .controller()
        .send(CheckoutEvent.CodeChanged({ input: fakeBookingCodes.free }));
      flow.controller().send(CheckoutEvent.ApplyCode());
      await pay(flow);
      await flow.untilState("Paying");

      const create = flow.checkout.booking.calls.find(
        (call) => call.endpoint === "createCheckout"
      );
      expect(create?.input.selection).toMatchObject({ ...selection, funding });
      expect(
        flow.checkout.booking.calls.some(
          ({ endpoint }) => endpoint === "applyCheckoutDiscountCode"
        )
      ).toBe(false);
    }
  );

  test("each details submission is a new checkout attempt", async () => {
    const flow = await startFlow();
    flow.checkout.booking.reject(
      "createCheckout",
      new CustomerCheckoutDetailsInvalid({ field: "contact.phone" })
    );
    await flow.untilState("Details");

    flow.controller().continueWith(sampleCheckoutDetails);
    await flow.until(
      ({ state }) => state._tag === "Details" && Option.isSome(state.notice)
    );
    flow.controller().continueWith(sampleCheckoutDetails);
    await flow.untilState("Review");

    expect(
      flow.checkout.booking.calls.flatMap((call) =>
        call.endpoint === "createCheckout" ? [call.input.checkoutAttemptId] : []
      )
    ).toEqual(["attempt-1", "attempt-2"]);
  });

  test("committed, response lost: Retry resends the identical create and settles", async () => {
    const flow = await startFlow();
    flow.checkout.booking.fail("createCheckout", "transport-failure");
    await flow.untilState("Details");

    flow.controller().continueWith(sampleCheckoutDetails);
    await flow.until(
      ({ state }) => state._tag === "Uncertain" && !state.retrying
    );
    const committed = flow.checkout.booking.attempted("session-1", "attempt-1");
    flow.controller().send(CheckoutEvent.Retry());
    const review = await flow.untilState("Review");

    const [first, second] = flow.checkout.booking.calls;
    expect(first?.endpoint).toBe("createCheckout");
    expect(second).toEqual(first);
    expect(committed).toBeDefined();
    expect(review.checkout.orderId).toBe(committed?.orderId ?? "");
  });

  test("committed, response lost: Retry resends the identical submit, which shows the status", async () => {
    const flow = await startFlow();
    flow.checkout.booking.fail("submitCheckout", "transport-failure");

    const review = await toReview(flow);
    await pay(flow);
    await flow.until(
      ({ state }) => state._tag === "Uncertain" && !state.retrying
    );
    flow.controller().send(CheckoutEvent.Retry());
    const done = await flow.untilState("Done");

    const submits = flow.checkout.booking.calls.filter(
      ({ endpoint }) => endpoint === "submitCheckout"
    );
    expect(submits).toHaveLength(2);
    expect(submits[1]).toEqual(submits[0]);
    expect(
      review.state._tag === "Review" && review.state.checkout.orderId
    ).toBe(done.orderId);
    expect(flow.checkout.browser.opened).toEqual([]);
  });

  test("a submit left unsettled at the hold's expiry shows the status", async () => {
    const flow = await startFlow();
    flow.checkout.booking.fail("submitCheckout", "transport-failure");

    const review = await toReview(flow);
    await pay(flow);
    await flow.until(
      ({ state }) => state._tag === "Uncertain" && !state.retrying
    );
    await flow.checkout.adjust(fakeHoldDuration);
    const done = await flow.untilState("Done");

    expect(
      review.state._tag === "Review" && review.state.checkout.orderId
    ).toBe(done.orderId);
  });

  test("sends the remembered code and forgets it once it is used up", async () => {
    const flow = await startFlow(rememberReferral);
    const { checkout } = flow;

    await toReview(flow);
    // Nothing is left to pay, so the submission uses the code up.
    flow
      .controller()
      .send(CheckoutEvent.CodeChanged({ input: fakeBookingCodes.free }));
    flow.controller().send(CheckoutEvent.ApplyCode());
    await flow.until(
      ({ state }) =>
        state._tag === "Review" && state.code.status._tag === "Applied"
    );
    await pay(flow);
    await flow.untilState("Done");
    await checkout.referral.untilApplied(
      RememberedReferralUpdate.$is("Forget")
    );

    expect(
      checkout.booking.calls.map(({ endpoint, referralCode }) => [
        endpoint,
        referralCode,
      ])
    ).toEqual([
      ["createCheckout", fakeBookingCodes.referral],
      ["listLegalDocuments", undefined],
      ["applyCheckoutDiscountCode", fakeBookingCodes.referral],
      ["submitCheckout", fakeBookingCodes.referral],
    ]);
    expect(checkout.browser.opened).toEqual([]);
    expect(checkout.device.storage.has(referralKey(checkout))).toBe(false);
  });

  test("remembers a referral code the customer applies", async () => {
    const flow = await startFlow();

    await toReview(flow);
    flow
      .controller()
      .send(CheckoutEvent.CodeChanged({ input: fakeBookingCodes.referral }));
    flow.controller().send(CheckoutEvent.ApplyCode());
    const applied = await flow.until(
      ({ state }) =>
        state._tag === "Review" && state.code.status._tag === "Applied"
    );
    await flow.checkout.referral.untilApplied(
      RememberedReferralUpdate.$is("Remember")
    );

    expect(applied.state).toMatchObject({
      flow: { rememberedReferralCode: Option.some(fakeBookingCodes.referral) },
    });
    expect(flow.checkout.device.storage.has(referralKey(flow.checkout))).toBe(
      true
    );
  });

  test("the hold clock ticks every second and has the server end the hold", async () => {
    const flow = await startFlow();
    const review = await toReview(flow);
    const startedAt = review.now;

    await flow.checkout.adjust(holdClockInterval);
    const ticked = await flow.until(({ now }) => now > startedAt);
    await runOutHold(flow, "cancelled");
    const ended = await flow.untilState("Restart");

    expect(ticked.now).toBe(startedAt + 1000);
    expect(ended.reason).toBe("hold_expired");
  });

  test("an order that turns out paid at its hold's end shows its status", async () => {
    const flow = await startFlow();
    await toReview(flow);
    await runOutHold(flow, "fulfilled");
    await flow.untilState("Done");
  });

  test.each([
    ["slow", -20],
    ["fast", 20],
  ] as const)(
    "a phone clock that is 20 minutes %s neither ends nor stretches the hold",
    async (_, minutes) => {
      const flow = await startFlow(async ({ booking, inRuntime }) => {
        const device = await inRuntime(Clock.currentTimeMillis);
        const now = new Date(device - minutes * 60_000);
        booking.now = () => now;
      });
      const review = await toReview(flow);
      await flow.checkout.adjust(fakeHoldDuration - 2000);
      await flow.until(
        ({ now }) => now >= review.now + fakeHoldDuration - 2000
      );
      await pay(flow);
      await flow.untilState("Done");

      const late = await startFlow(async ({ booking, inRuntime }) => {
        const device = await inRuntime(Clock.currentTimeMillis);
        const now = new Date(device - minutes * 60_000);
        booking.now = () => now;
      });
      await toReview(late);
      await runOutHold(late, "cancelled");
      await late.untilState("Restart");
    }
  );

  test("unmounting interrupts the running command; its answer never arrives", async () => {
    const flow = await startFlow();
    const open = Effect.runSync(Deferred.make<void>());
    const gate = Effect.runSync(Deferred.make<void>());
    const ended = Effect.runSync(
      Deferred.make<
        Exit.Exit<PaymentBrowserResult, PaymentBrowserUnavailable>
      >()
    );
    let answered = false;
    flow.checkout.browser.answerWith(
      Deferred.succeed(open, undefined).pipe(
        Effect.andThen(Deferred.await(gate)),
        Effect.tap(() =>
          Effect.sync(() => {
            answered = true;
          })
        ),
        Effect.as("returned" as const),
        Effect.onExit((exit) => Deferred.succeed(ended, exit))
      )
    );

    await toReview(flow);
    await pay(flow);
    await flow.untilState("Paying");
    await Effect.runPromise(Deferred.await(open));
    expect(flow.checkout.browser.opened).toHaveLength(1);
    flow.unmount();
    // The flow's teardown ends the page's command a few turns later.
    const exit = await Effect.runPromise(Deferred.await(ended));
    Effect.runSync(Deferred.succeed(gate, undefined));

    expect(Exit.hasInterrupts(exit)).toBe(true);
    expect(answered).toBe(false);
  });

  test("out of view, the payment page waits and opens once the screen is back", async () => {
    const flow = await startFlow();
    await flow.untilState("Details");
    flow.setFocused(false);

    // Everything else keeps running out of view: the hold, the documents,
    // the submit.
    await toReview(flow);
    await pay(flow);
    const paying = await flow.untilState("Paying");
    await settle();
    expect(flow.checkout.booking.endpoints).toEqual([
      "createCheckout",
      "listLegalDocuments",
      "submitCheckout",
    ]);
    expect(flow.checkout.browser.opened).toEqual([]);

    flow.setFocused(true);
    const done = await flow.untilState("Done");
    flow.setFocused(false);
    flow.setFocused(true);
    await settle();

    expect(done.orderId).toBe(paying.orderId);
    expect(flow.checkout.browser.opened).toEqual([
      { paymentUrl: paying.paymentUrl, returnUrl: paying.returnUrl },
    ]);
  });

  test("a blur the flow hasn't heard about yet still holds the page", async () => {
    const flow = await startFlow();
    // The submission is reported as its answer lands, before the payment
    // page would open: the screen leaves view right then.
    const reported = Effect.runSync(Deferred.make<void>());
    const capture = spyOn(analytics, "capture").mockImplementation(() => {
      flow.setFocused(false);
      Effect.runSync(Deferred.succeed(reported, undefined));
    });
    cleanups.push(() => capture.mockRestore());

    await toReview(flow);
    await pay(flow);
    await flow.untilState("Paying");
    await Effect.runPromise(Deferred.await(reported));
    await settle();
    expect(capture).toHaveBeenCalledTimes(1);
    expect(flow.checkout.browser.opened).toEqual([]);

    flow.setFocused(true);
    await flow.untilState("Done");
    expect(flow.checkout.browser.opened).toHaveLength(1);
  });

  test("a blur not yet rendered still holds the page", async () => {
    const flow = await startFlow();
    // The navigation leaves the screen as the submission is reported, before
    // React renders the blur.
    const capture = spyOn(analytics, "capture").mockImplementation(() =>
      flow.setInViewNow(false)
    );
    cleanups.push(() => capture.mockRestore());

    await toReview(flow);
    await pay(flow);
    await flow.untilState("Paying");
    await settle();
    expect(flow.checkout.browser.opened).toEqual([]);

    // The render catches up, then the customer comes back.
    flow.setFocused(false);
    flow.setInViewNow(true);
    flow.setFocused(true);
    await flow.untilState("Done");
    expect(flow.checkout.browser.opened).toHaveLength(1);
  });

  test("a blur the navigation took back before rendering opens the page on the next tick", async () => {
    const flow = await startFlow();
    const capture = spyOn(analytics, "capture").mockImplementation(() =>
      flow.setInViewNow(false)
    );
    cleanups.push(() => capture.mockRestore());

    await toReview(flow);
    await pay(flow);
    await flow.untilState("Paying");
    await settle();
    expect(flow.checkout.browser.opened).toEqual([]);

    // Back in view before React rendered the blur: no refocus arrives.
    flow.setInViewNow(true);
    await flow.checkout.adjust(holdClockInterval);
    await flow.untilState("Done");
    expect(flow.checkout.browser.opened).toHaveLength(1);
  });

  test("a page held out of view never opens once the screen unmounts", async () => {
    const flow = await startFlow();
    await flow.untilState("Details");
    flow.setFocused(false);

    await toReview(flow);
    await pay(flow);
    await flow.untilState("Paying");
    await settle();
    flow.unmount();
    await settle();
    flow.setFocused(true);
    await settle();

    expect(flow.checkout.browser.opened).toEqual([]);
  });

  test("a refocus the screen unmounts right after never opens the page", async () => {
    const flow = await startFlow();
    await flow.untilState("Details");
    flow.setFocused(false);

    await toReview(flow);
    await pay(flow);
    await flow.untilState("Paying");
    await settle();
    flow.setFocused(true);
    flow.unmount();
    await settle();

    expect(flow.checkout.browser.opened).toEqual([]);
  });
});

describe("a booking left unpaid at its review", () => {
  const heldReview = (flow: Flow) => () => heldReviews(flow.checkout)[0];

  test("is paid later in its own checkout, without a second order", async () => {
    const flow = await startFlow();
    const held = heldReview(flow);
    await toReview(flow);
    flow.unmount();

    const left = held();
    if (left === undefined) throw new Error("The review was not kept.");
    const resumed = checkoutFlowAtom({ ...left.request, resume: left.review });
    const { registry, booking } = flow.checkout;
    cleanups.push(registry.mount(resumed));
    const until = (matches: (running: RunningCheckout) => boolean) =>
      waitForValue(registry, resumed, matches);
    const send = (
      event: Parameters<ReturnType<Flow["controller"]>["send"]>[0]
    ) => checkoutController(registry.get(resumed)).send(event);
    // The terms are read and accepted anew.
    const { state } = await until(
      ({ state }) => state._tag === "Review" && state.legal._tag === "Loaded"
    );
    expect(state).toMatchObject({
      checkout: { orderId: left.review.checkout.orderId },
      consent: Option.none(),
    });
    send(CheckoutEvent.ToggleConsent({ accepted: true }));
    await until(
      ({ state }) => state._tag === "Review" && Option.isSome(state.consent)
    );
    send(CheckoutEvent.Pay());
    await until(
      ({ state }) => state._tag === "Paying" || state._tag === "Done"
    );

    const sent = (endpoint: string) =>
      booking.endpoints.filter((name) => name === endpoint).length;
    expect([sent("createCheckout"), sent("submitCheckout")]).toEqual([1, 1]);
    expect(held()).toBeUndefined();
  });

  test("is never offered for payment once a payment may have been sent", async () => {
    const flow = await startFlow();
    const held = heldReview(flow);
    await toReview(flow);
    flow.checkout.booking.fail("submitCheckout", "transport-failure");
    await pay(flow);
    await flow.untilState("Uncertain");

    flow.unmount();
    expect(held()).toBeUndefined();
  });

  test("stays the same while the clock ticks", async () => {
    const flow = await startFlow();
    const held = heldReview(flow);
    const { now } = await toReview(flow);
    const before = held()?.review;
    await flow.checkout.adjust(holdClockInterval);
    await flow.until((running) => running.now > now);
    expect(held()?.review).toBe(before);
  });
});

describe("two bookings left unpaid at their reviews", () => {
  /** Moves the server's clock and the app's. */
  const pass = (checkout: FakeCheckout, millis: number) => {
    const then = new Date(checkout.booking.now().getTime() + millis);
    checkout.booking.now = () => then;
    return checkout.adjust(millis);
  };

  /** Leaves a whole-day booking, then one without coffee on another day. */
  const leaveTwo = async () => {
    const first = await startFlow();
    const { checkout } = first;
    await toReview(first);
    first.unmount();
    // A minute later, so the first hold ends first.
    await pass(checkout, 60_000);
    const second = openAgain(
      checkout,
      checkout.request({
        family: "cowork",
        tier: "open-space",
        date: checkout.booking.dateIn(21),
        coffee: false,
      })
    );
    await toReview(second);
    second.unmount();
    const [one, other] = heldReviews(checkout);
    if (!(one && other)) throw new Error("expected both bookings held");
    return { checkout, one, other };
  };
  const heldOrders = (checkout: FakeCheckout) =>
    heldReviews(checkout).map(({ review }) => review.checkout.orderId);

  test("are each paid later in their own checkout, at their own price", async () => {
    const { checkout, one, other } = await leaveTwo();
    const orders = [one, other].map(({ review }) => review.checkout.orderId);
    expect(new Set(orders).size).toBe(2);
    expect(one.review.checkout.summary.total).not.toEqual(
      other.review.checkout.summary.total
    );

    // The one left first is paid last.
    for (const left of [other, one]) {
      const resumed = openAgain(checkout, {
        ...left.request,
        resume: left.review,
      });
      const { state } = await resumed.until(
        ({ state }) => state._tag === "Review" && state.legal._tag === "Loaded"
      );
      const { orderId, summary } = left.review.checkout;
      expect(state).toMatchObject({ checkout: { orderId, summary } });
      await pay(resumed);
      const done = await resumed.until(({ state }) => state._tag === "Done");
      expect(done.state).toMatchObject({ orderId });
      resumed.unmount();
      expect(heldOrders(checkout)).toEqual(
        left === other ? [one.review.checkout.orderId] : []
      );
    }
    const sent = (endpoint: string) =>
      checkout.booking.endpoints.filter((name) => name === endpoint).length;
    expect([sent("createCheckout"), sent("submitCheckout")]).toEqual([2, 2]);
  });

  test("lose only the one whose payment may have been sent", async () => {
    const { checkout, one, other } = await leaveTwo();
    const resumed = openAgain(checkout, {
      ...one.request,
      resume: one.review,
    });
    await resumed.until(
      ({ state }) => state._tag === "Review" && state.legal._tag === "Loaded"
    );
    checkout.booking.fail("submitCheckout", "transport-failure");
    await pay(resumed);
    await resumed.until(({ state }) => state._tag === "Uncertain");
    resumed.unmount();

    expect(heldOrders(checkout)).toEqual([other.review.checkout.orderId]);
  });

  test("lose only the one whose checkout starts over", async () => {
    const { checkout, one, other } = await leaveTwo();
    const resumed = openAgain(checkout, {
      ...one.request,
      resume: one.review,
    });
    await resumed.until(({ state }) => state._tag === "Review");
    checkout.workspace.setOrderStatus(
      CustomerReservationOrderId.make(one.review.checkout.orderId),
      "cancelled"
    );
    await pass(checkout, fakeHoldDuration - 60_000);
    await resumed.until(({ state }) => state._tag === "Restart");

    expect(heldOrders(checkout)).toEqual([other.review.checkout.orderId]);
  });

  test.each(["cancelled", "fulfilled", "pending"] as const)(
    "lose only the one its status screen reads as %s",
    async (status) => {
      const { checkout, one, other } = await leaveTwo();
      const orderId = CustomerReservationOrderId.make(
        one.review.checkout.orderId
      );
      const read = orderStatusAtoms.status(orderId);
      cleanups.push(checkout.registry.mount(read));
      checkout.registry.update(
        orderStatusAtoms.focus(orderId),
        focusGained("normal", Symbol())
      );
      await waitForValue(
        checkout.registry,
        read,
        ({ order }) => order.status === "created"
      );
      expect(heldOrders(checkout)).toHaveLength(2);

      checkout.workspace.setOrderStatus(orderId, status);
      checkout.registry.set(orderStatusAtoms.refreshRequests(orderId), 1);
      await waitForValue(
        checkout.registry,
        read,
        ({ order }) => order.status === status
      );
      expect(heldOrders(checkout)).toEqual([other.review.checkout.orderId]);
    }
  );
});

describe("a checkout sent for payment", () => {
  const submits = ({ booking }: FakeCheckout) =>
    booking.endpoints.filter((endpoint) => endpoint === "submitCheckout")
      .length;

  const start = async () => {
    let request: CheckoutRequest | undefined;
    const flow = await startFlow(undefined, (checkout) => {
      request = checkout.request();
      return request;
    });
    if (request === undefined) throw new Error("expected a request");
    return { flow, request };
  };

  test.each([
    ["before its answer arrived", false],
    ["after its answer was lost", true],
  ] as const)(
    "is never paid again from another screen: left %s",
    async (_, lost) => {
      const { flow, request } = await start();
      await toReview(flow);
      const left = onlyHeld(flow.checkout);
      flow.checkout.booking.fail("submitCheckout", "transport-failure");
      await pay(flow);
      await flow.until(({ state }) =>
        lost
          ? state._tag === "Uncertain"
          : state._tag === "Review" && Option.isSome(state.pending)
      );
      flow.unmount();

      for (const again of [request, { ...left.request, resume: left.review }]) {
        const { state } = await openAgain(flow.checkout, again).until(
          () => true
        );
        expect(state).toMatchObject({
          _tag: "Done",
          orderId: left.review.checkout.orderId,
        });
      }
      expect(submits(flow.checkout)).toBeLessThanOrEqual(1);
    }
  );

  test("is sent once when two screens hold the same order", async () => {
    const { flow } = await start();
    await toReview(flow);
    const { request, review } = onlyHeld(flow.checkout);
    flow.unmount();
    const screens = [0, 1].map(() =>
      openAgain(flow.checkout, { ...request, resume: review })
    );
    for (const screen of screens) {
      await screen.until(
        ({ state }) => state._tag === "Review" && state.legal._tag === "Loaded"
      );
      screen.controller().send(CheckoutEvent.ToggleConsent({ accepted: true }));
      await screen.until(
        ({ state }) => state._tag === "Review" && Option.isSome(state.consent)
      );
    }
    for (const screen of screens) screen.controller().send(CheckoutEvent.Pay());
    for (const screen of screens) {
      await screen.until(({ state }) => state._tag === "Done");
    }
    expect(submits(flow.checkout)).toBe(1);
  });

  test("can be paid again once the server says that nothing was taken", async () => {
    const { flow } = await start();
    await toReview(flow);
    flow.checkout.booking.fail("submitCheckout", "service-unavailable");
    await pay(flow);
    await flow.until(
      ({ state }) => state._tag === "Review" && Option.isNone(state.pending)
    );
    const { request, review } = onlyHeld(flow.checkout);
    flow.unmount();
    const { state } = await openAgain(flow.checkout, {
      ...request,
      resume: review,
    }).until(() => true);
    expect(state._tag).toBe("Review");
  });
});

describe("a finished booking", () => {
  /** Ends the hold-and-pay path one way; the flow then reaches `Done`. */
  const finishes: ReadonlyArray<
    readonly [string, (flow: Flow) => Promise<void>]
  > = [
    ["the payment page returns", (flow) => pay(flow)],
    [
      "the payment page is dismissed",
      async (flow) => {
        flow.checkout.browser.answerWith(Effect.succeed("dismissed"));
        await pay(flow);
      },
    ],
    [
      "nothing is left to pay",
      async (flow) => {
        flow
          .controller()
          .send(CheckoutEvent.CodeChanged({ input: fakeBookingCodes.free }));
        flow.controller().send(CheckoutEvent.ApplyCode());
        await flow.until(
          ({ state }) =>
            state._tag === "Review" && state.code.status._tag === "Applied"
        );
        await pay(flow);
      },
    ],
    [
      "an unsettled submit is retried",
      async (flow) => {
        flow.checkout.booking.fail("submitCheckout", "transport-failure");
        await pay(flow);
        await flow.until(
          ({ state }) => state._tag === "Uncertain" && !state.retrying
        );
        flow.controller().send(CheckoutEvent.Retry());
      },
    ],
    [
      "the hold expires on an unsettled submit",
      async (flow) => {
        flow.checkout.booking.fail("submitCheckout", "transport-failure");
        await pay(flow);
        await flow.until(
          ({ state }) => state._tag === "Uncertain" && !state.retrying
        );
        await flow.checkout.adjust(fakeHoldDuration);
      },
    ],
  ];

  test.each(finishes)(
    "reads the Reservations list again once: %s",
    async (_, finish) => {
      const flow = await startFlow();
      const reads = await showReservations(flow.checkout);
      expect(reads()).toBe(1);

      await toReview(flow);
      expect(reads()).toBe(1);
      await finish(flow);
      await flow.untilState("Done");
      await untilReads(flow.checkout, reads, 2);
      // The clock keeps ticking on the finished flow; nothing reads again.
      await flow.checkout.adjust(holdClockInterval);
      await flow.checkout.adjust(holdClockInterval);
      flow.unmount();
      await settle();

      expect(reads()).toBe(2);
    }
  );

  test.each([
    ["the payment page stays open", Effect.never],
    [
      "the payment page can't open",
      Effect.fail(new PaymentBrowserUnavailable({ cause: "busy" })),
    ],
  ] as const)(
    "left at the payment page, reads the list again once as the screen goes: %s",
    async (_, page) => {
      const flow = await startFlow();
      const reads = await showReservations(flow.checkout);
      flow.checkout.browser.answerWith(page);

      await toReview(flow);
      await pay(flow);
      await flow.untilState("Paying");
      await settle();
      expect(reads()).toBe(1);
      flow.unmount();
      await untilReads(flow.checkout, reads, 2);
      await settle();

      expect(reads()).toBe(2);
    }
  );

  test("left unpaid at its review, reads nothing", async () => {
    const flow = await startFlow();
    const reads = await showReservations(flow.checkout);

    await toReview(flow);
    flow.unmount();
    await settleAll();
    await flow.checkout.adjust("30 minutes");
    await settleAll();
    expect(reads()).toBe(1);
  });

  test("with the Reservations list not shown, reads nothing", async () => {
    const flow = await startFlow();

    await toReview(flow);
    await pay(flow);
    await flow.untilState("Done");
    await settle();

    expect(flow.checkout.workspace.calls).not.toContain("listReservations");
  });

  test("a checkout that restarts reads nothing", async () => {
    const flow = await startFlow();
    const reads = await showReservations(flow.checkout);

    await toReview(flow);
    await runOutHold(flow, "cancelled");
    await flow.untilState("Restart");
    await settle();

    expect(reads()).toBe(1);
  });
});

describe("My bookings and the orders the app knows", () => {
  const listOf = ({ registry }: FakeCheckout) =>
    Option.getOrThrow(AsyncResult.value(registry.get(reservationsListAtom)));
  const currentRows = (checkout: FakeCheckout) => {
    const { groups } = listOf(checkout);
    return [...Option.toArray(groups.featured), ...groups.moreCurrent];
  };
  const confirming = (checkout: FakeCheckout) =>
    [...currentRows(checkout), ...listOf(checkout).groups.past].some(
      (row) => row.confirming === true
    );
  const refreshList = async (checkout: FakeCheckout) => {
    checkout.registry.refresh(reservationHistoryAtom);
    await settleAll();
  };

  /** An account without reservations, its list shown, then `left` taken. */
  const startEmpty = async () => {
    const flow = await startFlow(async ({ workspace }) => {
      const history = { current: [], past: [], unavailable: [] };
      workspace.data = { ...workspace.data, history };
    });
    const { checkout } = flow;
    const reads = await showReservations(checkout);
    cleanups.push(checkout.registry.mount(reservationsListAtom));
    expect(listOf(checkout).groups.empty).toBe(true);
    return { flow, checkout, reads };
  };

  /** Spends the account's reads until one fewer than the reserve is left. */
  const spendToReserve = (checkout: FakeCheckout) =>
    checkout.inRuntime(
      Effect.flatMap(Effect.service(AccountReadBudget), (budget) =>
        budget.spend.pipe(
          Effect.andThen(budget.remaining),
          Effect.repeat({ until: (left) => left < automaticRefreshReserve })
        )
      )
    );

  /** The server's list as if it ended the order. */
  const cancelOnServer = ({ workspace }: FakeCheckout, orderId: string) => {
    const { current, past } = workspace.data.history;
    const isIt = (row: { readonly orderId?: string | undefined }) =>
      row.orderId === orderId;
    workspace.data = {
      ...workspace.data,
      history: {
        ...workspace.data.history,
        current: current.filter((row) => !isIt(row)),
        past: [
          ...past,
          ...current
            .filter(isIt)
            .map((row) => ({ ...row, status: "cancelled" as const })),
        ],
      },
    };
  };

  test("an order left unpaid shows from memory, without a read", async () => {
    const { flow, checkout, reads } = await startEmpty();
    await toReview(flow);
    await spendToReserve(checkout);
    flow.unmount();
    await settleAll();

    const { orderId } = onlyHeld(checkout).review.checkout;
    expect(listOf(checkout).groups.empty).toBe(false);
    expect(currentRows(checkout)).toMatchObject([
      { orderId, status: "pending" },
    ]);
    expect(confirming(checkout)).toBe(false);
    expect(reads()).toBe(1);
  });

  test("the row from memory says the same as the server's", async () => {
    const { flow, checkout } = await startEmpty();
    await toReview(flow);
    const [known] = currentRows(checkout);
    await refreshList(checkout);
    const [listed, ...others] = currentRows(checkout);

    expect(others).toEqual([]);
    expect(listed?.id).not.toBe(known?.id);
    expect(known).toMatchObject({
      orderId: listed?.orderId,
      product: listed?.product,
      status: listed?.status,
      startsAt: listed?.startsAt,
      endsAt: listed?.endsAt,
    });
  });

  test("a sent order is being confirmed until the server knows its outcome", async () => {
    const { flow, checkout } = await startEmpty();
    const { state } = await toReview(flow);
    if (state._tag !== "Review") throw new Error("expected a review");
    const { orderId } = state.checkout;
    checkout.booking.fail("submitCheckout", "transport-failure");
    await pay(flow);
    await flow.untilState("Uncertain");
    await spendToReserve(checkout);
    flow.unmount();
    await settleAll();

    expect(currentRows(checkout)).toMatchObject([
      { orderId, status: "pending" },
    ]);
    expect(confirming(checkout)).toBe(true);

    await refreshList(checkout);
    expect(currentRows(checkout)).toMatchObject([{ orderId }]);
    expect(confirming(checkout)).toBe(true);

    confirmOnServer(checkout, CustomerReservationOrderId.make(orderId));
    await refreshList(checkout);
    expect(currentRows(checkout)).toMatchObject([
      { orderId, status: "confirmed" },
    ]);
    expect(confirming(checkout)).toBe(false);
  });

  test("an order its own status confirms stays until the list has it", async () => {
    const { flow, checkout } = await startEmpty();
    const { state } = await toReview(flow);
    if (state._tag !== "Review") throw new Error("expected a review");
    const orderId = CustomerReservationOrderId.make(state.checkout.orderId);
    checkout.booking.fail("submitCheckout", "transport-failure");
    await pay(flow);
    await flow.untilState("Uncertain");
    flow.unmount();
    checkout.workspace.setOrderStatus(orderId, "fulfilled");
    checkout.workspace.fail("listReservations", "service-unavailable");
    await openBooking(checkout, orderId);

    expect(currentRows(checkout)).toMatchObject([
      { orderId, status: "confirmed" },
    ]);
    expect(confirming(checkout)).toBe(false);
  });

  /** Sends an order for tomorrow whose answer is lost, then leaves it. */
  const loseAnswer = async () => {
    const started = await startEmpty();
    const { checkout } = started;
    started.flow.unmount();
    const request = checkout.request({
      family: "cowork",
      tier: "open-space",
      date: checkout.booking.dateIn(1),
      coffee: true,
    });
    const screen = openAgain(checkout, request);
    const { state } = await toReview(screen);
    if (state._tag !== "Review") throw new Error("expected a review");
    checkout.booking.fail("submitCheckout", "transport-failure");
    await pay(screen);
    await screen.until(({ state }) => state._tag === "Uncertain");
    screen.unmount();
    await settleAll();
    const orderId = CustomerReservationOrderId.make(state.checkout.orderId);
    return { ...started, request, orderId };
  };

  const setHistory = (
    { workspace }: FakeCheckout,
    change: Partial<CustomerReservationHistory>
  ) => {
    workspace.data = {
      ...workspace.data,
      history: { ...workspace.data.history, ...change },
    };
  };

  /** The server confirms the order, for its status and its list alike. */
  const confirmOnServer = (
    checkout: FakeCheckout,
    orderId: CustomerReservationOrderId
  ) => {
    checkout.workspace.setOrderStatus(orderId, "fulfilled");
    setHistory(checkout, {
      current: checkout.workspace.data.history.current.map((row) =>
        row.orderId === orderId ? { ...row, status: "confirmed" as const } : row
      ),
    });
  };

  /** Opens the order's own screen, which reads its status. */
  const openBooking = async (
    { registry }: FakeCheckout,
    orderId: CustomerReservationOrderId
  ) => {
    const read = orderStatusAtoms.status(orderId);
    cleanups.push(registry.mount(read));
    registry.update(
      orderStatusAtoms.focus(orderId),
      focusGained("normal", Symbol())
    );
    await waitForValue(registry, read, () => true);
    await settleAll();
  };

  /** Starts a list read, whose answer is the server's list at `release`. */
  const holdList = async (checkout: FakeCheckout) => {
    const api = await checkout.inRuntime(Effect.service(CustomerApi));
    const answered = await Effect.runPromise(Deferred.make<void>());
    const read = api.reservations.listReservations;
    const held = spyOn(api.reservations, "listReservations");
    held.mockImplementationOnce((args) =>
      Deferred.await(answered).pipe(
        Effect.andThen(Effect.suspend(() => read(args)))
      )
    );
    checkout.registry.refresh(reservationHistoryAtom);
    await settleAll();
    expect(held).toHaveBeenCalledTimes(1);
    return async () => {
      await Effect.runPromise(Deferred.succeed(answered, undefined));
      await settleAll();
      held.mockRestore();
    };
  };

  /** Like `holdList`, for the order's own status as the server has it now. */
  const holdStatus = async (
    checkout: FakeCheckout,
    orderId: CustomerReservationOrderId
  ) => {
    const api = await checkout.inRuntime(Effect.service(CustomerApi));
    const answered = await Effect.runPromise(Deferred.make<void>());
    const read = api.reservations.getReservationStatus;
    const held = spyOn(api.reservations, "getReservationStatus");
    held.mockImplementationOnce((args) =>
      read(args).pipe(Effect.tap(() => Deferred.await(answered)))
    );
    const { registry } = checkout;
    cleanups.push(registry.mount(orderStatusAtoms.status(orderId)));
    registry.update(
      orderStatusAtoms.focus(orderId),
      focusGained("normal", Symbol())
    );
    await settleAll();
    expect(held).toHaveBeenCalledTimes(1);
    return async () => {
      await Effect.runPromise(Deferred.succeed(answered, undefined));
      await settleAll();
      held.mockRestore();
    };
  };

  /** The checkout the server hands back for paying `orderId` again. */
  const paidAgain = (
    checkout: FakeCheckout,
    { selection, locale }: CheckoutRequest,
    orderId: string
  ): CheckoutRequest => {
    const summary = sampleSummary({ lines: pricedLines(selection) });
    const inHold = new Date(
      checkout.booking.now().getTime() + fakeHoldDuration
    );
    return {
      _tag: "PaymentRetry",
      locale,
      selection,
      checkout: {
        status: "ready",
        orderId,
        payStateToken: "pay-state-again",
        expiresAt: inHold.toISOString(),
        holdExpiresAt: inHold.toISOString(),
        summary,
        earlyPerformanceConsent: {
          required: false,
          requiredFrom: inHold.toISOString(),
        },
      },
      details: {
        bookingFor: "self",
        contact: { name: "Alex Sample", email: testEmailAddress("alex") },
        billing: { purpose: "personal", invoice: "none" },
      },
      previousTotal: summary.total,
    };
  };

  const anotherDay = (checkout: FakeCheckout) =>
    checkout.request({
      family: "cowork",
      tier: "open-space",
      date: checkout.booking.dateIn(2),
      coffee: true,
    });

  const expectCancelled = (checkout: FakeCheckout, orderId: string) => {
    const { groups } = listOf(checkout);
    expect(groups.past).toMatchObject([{ orderId, status: "cancelled" }]);
    expect(currentRows(checkout)).toEqual([]);
    expect(visitsAt(groups, checkout.booking.now()).first).toBeUndefined();
  };

  test("a cancelled list wins over a confirmation read while it was on its way", async () => {
    const { checkout, orderId } = await loseAnswer();
    await refreshList(checkout);
    const answerList = await holdList(checkout);
    confirmOnServer(checkout, orderId);
    await openBooking(checkout, orderId);
    expect(currentRows(checkout)).toMatchObject([
      { orderId, status: "confirmed" },
    ]);
    cancelOnServer(checkout, orderId);
    await answerList();

    expectCancelled(checkout, orderId);
  });

  test("a confirmation asked for before the list cancelled comes too late", async () => {
    const { checkout, orderId } = await loseAnswer();
    await refreshList(checkout);
    confirmOnServer(checkout, orderId);
    const answerStatus = await holdStatus(checkout, orderId);
    cancelOnServer(checkout, orderId);
    await refreshList(checkout);
    expectCancelled(checkout, orderId);
    // Nothing but the slow confirmation arrives from here on.
    checkout.workspace.fail("listReservations", "service-unavailable");
    await answerStatus();

    expectCancelled(checkout, orderId);
  });

  test("a cancelled list asked for before an unpaid booking was opened again still ends it", async () => {
    const { flow, checkout } = await startEmpty();
    await toReview(flow);
    flow.unmount();
    await refreshList(checkout);
    const { request, review } = onlyHeld(checkout);
    const { orderId } = review.checkout;
    const answerList = await holdList(checkout);
    const again = openAgain(checkout, { ...request, resume: review });
    await again.until(
      ({ state }) => state._tag === "Review" && state.legal._tag === "Loaded"
    );
    checkout.booking.fail("submitCheckout", "transport-failure");
    await pay(again);
    await again.until(({ state }) => state._tag === "Uncertain");
    cancelOnServer(checkout, orderId);
    await answerList();

    expectCancelled(checkout, orderId);
  });

  test.each([
    ["another checkout is open", true],
    ["its own checkout is open", false],
  ] as const)(
    "a cancelled status wins over the list that confirmed the booking before it, while %s",
    async (_, moved) => {
      const { checkout, request, orderId } = await loseAnswer();
      const { registry } = checkout;
      const next = moved ? anotherDay(checkout) : request;
      registry.set(checkoutRequestAtom, Option.some(next));
      await refreshList(checkout);
      const answerList = await holdList(checkout);
      confirmOnServer(checkout, orderId);
      checkout.workspace.setOrderStatus(orderId, "cancelled");
      const answerStatus = await holdStatus(checkout, orderId);
      await answerList();
      expect(currentRows(checkout)).toMatchObject([
        { orderId, status: "confirmed" },
      ]);
      await answerStatus();

      expectCancelled(checkout, orderId);
    }
  );

  test("a booking the list confirmed goes once the list no longer has it", async () => {
    const { checkout, orderId } = await loseAnswer();
    await refreshList(checkout);
    confirmOnServer(checkout, orderId);
    await refreshList(checkout);
    expect(currentRows(checkout)).toHaveLength(1);
    setHistory(checkout, { current: [] });
    await refreshList(checkout);

    expect(listOf(checkout).groups.empty).toBe(true);
  });

  test("the same thing can be booked again after the list confirmed it", async () => {
    const { checkout, request, orderId } = await loseAnswer();
    await refreshList(checkout);
    confirmOnServer(checkout, orderId);
    await refreshList(checkout);
    // The same booking, asked for anew.
    const again = openAgain(checkout, { ...request });
    const { state } = await toReview(again);
    if (state._tag !== "Review") throw new Error("expected a review");

    expect(state.checkout.orderId).not.toBe(String(orderId));
    expect(
      currentRows(checkout)
        .map((row) => row.status)
        .toSorted()
    ).toEqual(["confirmed", "pending"]);
  });

  test("a checkout still open doesn't bring back the booking the list cancelled", async () => {
    const { flow, checkout } = await startEmpty();
    const { state } = await toReview(flow);
    if (state._tag !== "Review") throw new Error("expected a review");
    const { orderId } = state.checkout;
    checkout.booking.fail("submitCheckout", "transport-failure");
    await pay(flow);
    await flow.until(
      ({ state }) => state._tag === "Uncertain" && !state.retrying
    );
    await refreshList(checkout);
    cancelOnServer(checkout, orderId);
    await refreshList(checkout);
    expectCancelled(checkout, orderId);

    const api = await checkout.inRuntime(Effect.service(CustomerApi));
    spyOn(api.booking, "submitCheckout").mockReturnValue(Effect.never);
    flow.controller().send(CheckoutEvent.Retry());
    await flow.until(
      ({ state }) => state._tag === "Uncertain" && state.retrying
    );
    await settleAll();
    expectCancelled(checkout, orderId);
  });

  test("a cancelled list asked for before paying again says nothing of the new payment", async () => {
    const { checkout, request, orderId } = await loseAnswer();
    await refreshList(checkout);
    cancelOnServer(checkout, orderId);
    const answerList = await holdList(checkout);

    const left = checkout.registry.get(openOrdersAtom).get(orderId);
    checkout.registry.update(openOrdersAtom, withoutOrder(orderId));
    const again = openAgain(checkout, paidAgain(checkout, request, orderId));
    await again.until(
      ({ state }) => state._tag === "Review" && state.legal._tag === "Loaded"
    );
    const api = await checkout.inRuntime(Effect.service(CustomerApi));
    spyOn(api.booking, "submitCheckout").mockReturnValue(Effect.never);
    await pay(again);
    await again.until(
      ({ state }) => state._tag === "Review" && Option.isSome(state.pending)
    );
    await settleAll();
    const sent = checkout.registry.get(openOrdersAtom).get(orderId);
    expect(sent?.attempt).not.toBe(left?.attempt);
    await answerList();

    expect(currentRows(checkout)).toMatchObject([
      { orderId, status: "pending", confirming: true },
    ]);
  });

  test.each(["paid_awaiting_delivery", "paid_delivery_delayed"] as const)(
    "a booking is confirmed once its status says %s",
    async (status) => {
      const { checkout, orderId } = await loseAnswer();
      await refreshList(checkout);
      checkout.workspace.setOrderStatus(orderId, status);
      await openBooking(checkout, orderId);

      expect(currentRows(checkout)).toMatchObject([
        { orderId, status: "confirmed" },
      ]);
      expect(confirming(checkout)).toBe(false);
    }
  );

  test("a confirmed booking stays in the list while the device saves it", async () => {
    const { checkout, orderId } = await loseAnswer();
    const { registry } = checkout;
    confirmOnServer(checkout, orderId);
    await openBooking(checkout, orderId);
    // Another checkout is open now, so this order is no longer kept for it.
    registry.set(checkoutRequestAtom, Option.some(checkout.request()));
    const storage = await checkout.inRuntime(
      Effect.service(AccountScopedStorage)
    );
    const saving = await Effect.runPromise(Deferred.make<void>());
    const save = spyOn(storage, "setItem").mockImplementation(() =>
      Deferred.await(saving)
    );
    const seen: string[][] = [];
    cleanups.push(
      registry.subscribe(reservationsListAtom, () =>
        seen.push(
          currentRows(checkout).map(
            ({ orderId, status }) => `${orderId} ${status}`
          )
        )
      )
    );
    await refreshList(checkout);

    // The device hasn't saved yet, and the new list is there already.
    expect(save).toHaveBeenCalledTimes(1);
    expect(registry.get(reservationHistoryAtom).waiting).toBe(false);
    expect(registry.get(openOrdersAtom).get(orderId)).toMatchObject({
      status: "confirmed",
      listed: true,
    });
    expect(seen.length).toBeGreaterThan(0);
    for (const rows of seen) expect(rows).toEqual([`${orderId} confirmed`]);
    await Effect.runPromise(Deferred.succeed(saving, undefined));
    await settleAll();
    expect(currentRows(checkout)).toMatchObject([
      { orderId, status: "confirmed" },
    ]);
  });

  test("a booking just confirmed shows so over a list read shortly before", async () => {
    const { checkout, orderId, reads } = await loseAnswer();
    await refreshList(checkout);
    const [listed] = currentRows(checkout);
    expect(listed).toMatchObject({ orderId, status: "pending" });
    const before = reads();
    await checkout.adjust("2 seconds");
    confirmOnServer(checkout, orderId);
    await openBooking(checkout, orderId);
    checkout.registry.set(refreshOnReturnAtom, [reservationHistoryAtom]);
    await settleAll();

    expect(reads()).toBe(before);
    expect(currentRows(checkout)).toMatchObject([
      { id: listed?.id, orderId, status: "confirmed" },
    ]);
    expect(confirming(checkout)).toBe(false);
  });

  test.each([
    ["an empty list", undefined],
    ["a list that can't be read", "service-unavailable"],
  ] as const)(
    "a payment without a result is past once its visit is over, with %s",
    async (_, failure) => {
      const { checkout, request, orderId } = await loseAnswer();
      const later = {
        id: "later",
        product: { kind: "office" as const },
        startsAt: pragueMidnight(checkout.booking.dateIn(20)).toISOString(),
        endsAt: pragueMidnight(checkout.booking.dateIn(21)).toISOString(),
        seats: 2,
        status: "confirmed" as const,
      };
      setHistory(checkout, { current: [later] });
      await refreshList(checkout);
      expect(currentRows(checkout)).toMatchObject([
        { orderId },
        { id: "later" },
      ]);
      if (failure) checkout.workspace.fail("listReservations", failure);
      await checkout.adjust("3 days");
      await refreshList(checkout);

      expect(currentRows(checkout)).toMatchObject([{ id: "later" }]);
      expect(listOf(checkout).groups.past).toMatchObject([
        { orderId, status: "pending", confirming: true },
      ]);
      // It still can't be paid a second time.
      const { state } = await openAgain(checkout, request).until(() => true);
      expect(state._tag).toBe("Done");
    }
  );

  test("an answer without the order ends nothing", async () => {
    const { flow, checkout } = await startEmpty();
    await toReview(flow);
    flow.unmount();
    const { orderId } = onlyHeld(checkout).review.checkout;
    const { history } = checkout.workspace.data;
    checkout.workspace.data = {
      ...checkout.workspace.data,
      history: { ...history, current: [] },
    };
    await refreshList(checkout);
    expect(currentRows(checkout)).toMatchObject([{ orderId }]);
    expect(onlyHeld(checkout).review.checkout.orderId).toBe(orderId);
  });

  test("one list read settles four cancelled holds and keeps a running one", async () => {
    const { flow, checkout } = await startEmpty();
    const { registry } = checkout;
    const leave = async (day: number, screen: Screen & { unmount(): void }) => {
      const { state } = await toReview(screen);
      screen.unmount();
      if (state._tag !== "Review") throw new Error(`no review on day ${day}`);
      return state.checkout.orderId;
    };
    const orders = [await leave(20, flow)];
    for (const day of [21, 22, 23, 24]) {
      const request = checkout.request({
        family: "cowork",
        tier: "open-space",
        date: checkout.booking.dateIn(day),
        coffee: true,
      });
      orders.push(await leave(day, openAgain(checkout, request)));
    }
    const running = orders.pop();
    for (const orderId of orders) cancelOnServer(checkout, orderId);

    await refreshList(checkout);
    const held = [...registry.get(openOrdersAtom)].filter(([, order]) =>
      OpenOrder.$is("Held")(order)
    );
    expect(held.map(([orderId]) => orderId)).toEqual([String(running)]);
  });

  test("a hold whose time is over goes with the next answer, whatever it lists", async () => {
    const { flow, checkout } = await startEmpty();
    await toReview(flow);
    flow.unmount();
    checkout.workspace.data = {
      ...checkout.workspace.data,
      history: { current: [], past: [], unavailable: [] },
    };
    await checkout.adjust(fakeHoldDuration);
    await refreshList(checkout);

    expect(checkout.registry.get(openOrdersAtom).size).toBe(0);
    expect(listOf(checkout).groups.empty).toBe(true);
  });

  test("a paid order shows once, as the list confirms it", async () => {
    const { flow, checkout } = await startEmpty();
    await toReview(flow);
    checkout.booking.fail("submitCheckout", "transport-failure");
    await pay(flow);
    await flow.untilState("Uncertain");
    flow.unmount();
    const { history } = checkout.workspace.data;
    checkout.workspace.data = {
      ...checkout.workspace.data,
      history: {
        ...history,
        current: history.current.map((row) => ({
          ...row,
          status: "confirmed" as const,
        })),
      },
    };
    await refreshList(checkout);

    expect(currentRows(checkout)).toMatchObject([{ status: "confirmed" }]);
    expect(confirming(checkout)).toBe(false);
  });

  test("a confirmed order is never paid again from its own checkout", async () => {
    const { flow, checkout } = await startEmpty();
    await toReview(flow);
    const left = onlyHeld(checkout);
    flow.unmount();
    const request = { ...left.request, resume: left.review };
    checkout.registry.set(checkoutRequestAtom, Option.some(request));
    const paying = openAgain(checkout, request);
    await paying.until(
      ({ state }) => state._tag === "Review" && state.legal._tag === "Loaded"
    );
    await pay(paying);
    await paying.until(({ state }) => state._tag === "Done");
    paying.unmount();
    const { history } = checkout.workspace.data;
    checkout.workspace.data = {
      ...checkout.workspace.data,
      history: {
        ...history,
        current: history.current.map((row) => ({
          ...row,
          status: "confirmed" as const,
        })),
      },
    };
    await refreshList(checkout);

    const { state } = await openAgain(checkout, request).until(() => true);
    expect(state._tag).toBe("Done");
  });
});

describe("checkoutOvernightStay", () => {
  const overnight = {
    family: "cowork",
    tier: "reserved-desk",
    date: "2026-11-26",
    stay: "overnight",
  } as const;
  const noonToNoon = { startTime: "12:00", endTime: "12:00" };
  const summary = sampleSummary({ lines: pricedLines(overnight) });
  const retry: CheckoutRequest = {
    _tag: "PaymentRetry",
    locale: "en-US",
    selection: overnight,
    checkout: {
      status: "ready",
      orderId: "retried-order",
      payStateToken: "pay-state-retry",
      expiresAt: "2026-11-20T10:30:00.000Z",
      holdExpiresAt: "2026-11-20T10:10:00.000Z",
      summary,
      earlyPerformanceConsent: {
        required: false,
        requiredFrom: "2026-11-26T00:00:00.000Z",
      },
    },
    details: {
      bookingFor: "self",
      contact: {
        name: "Synthetic Booker",
        email: testEmailAddress("booker"),
      },
      billing: { purpose: "personal", invoice: "none" },
    },
    previousTotal: summary.total,
  };
  const catalog = sampleOfferings("en-US", "2026-11-20").offerings.map(
    (offering) =>
      offering.family === "cowork" && offering.tier === "reserved-desk"
        ? { ...offering, overnightStay: noonToNoon }
        : offering
  );
  const shownStay = (
    request: CheckoutRequest,
    offerings: ReadonlyArray<CustomerOffering> = catalog
  ) =>
    bookingOverviewOf(
      request.selection,
      false,
      checkoutOvernightStay(request, Option.some(offerings))
    );

  test("an order paid again shows the catalog's overnight times", () => {
    expect(shownStay(retry)).toMatchObject({
      date: "2026-11-26",
      overnight: Option.some({
        start: "12:00",
        end: "12:00",
        endDate: "2026-11-27",
      }),
    });
  });

  test("an order paid again shows only its date until the catalog has loaded", () => {
    expect(checkoutOvernightStay(retry, Option.none())).toBeUndefined();
  });

  test("an order paid again shows only its date once the catalog stops offering overnight", () => {
    const dayOnly = withReservedDeskOvernightStay(
      sampleOfferings("en-US", "2026-11-20").offerings,
      undefined
    );
    expect(shownStay(retry, dayOnly)).toMatchObject({
      overnight: Option.none(),
    });
  });

  test("a new booking keeps the times its family screen handed over", () => {
    const booking: CheckoutRequest = {
      _tag: "Booking",
      locale: "en-US",
      selection: overnight,
      advertisedPriceToken: "token",
      quote: {
        summary,
        regularPrice: summary.total,
        websiteSelectionPath: undefined,
      },
      overnightStay: { startTime: "11:00", endTime: "11:00" },
    };
    expect(checkoutOvernightStay(booking, Option.some(catalog))).toEqual({
      startTime: "11:00",
      endTime: "11:00",
    });
  });
});
