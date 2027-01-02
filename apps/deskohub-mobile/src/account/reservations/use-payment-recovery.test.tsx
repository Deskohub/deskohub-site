import { describe, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { CustomerPaymentRetryRefusedReason } from "@deskohub/workspace-customer-api";
import { RegistryContext, useAtomSet, useAtomValue } from "@effect/atom-react";
import { Effect, Option } from "effect";
import { AsyncResult } from "effect/reactivity";
import { act, useEffect } from "react";
import { heldReviewAtom } from "../../booking/checkout/checkout-flow";
import { startPaymentRetry } from "../../booking/checkout/checkout-machine";
import { makeFakeCheckout } from "../../booking/testing/fake-checkout";
import { makeFakeCustomerData } from "../../customer-api/testing/customer-data-test-registry";
import { sampleDeskOrderId } from "../../customer-api/testing/sample-fixtures";
import { AppLocaleProvider } from "../../i18n/locale-context";
import { clientRoot } from "../../testing/client-root";
import { eventually, quietly } from "../../testing/eventually";
import { expoRouterStandIn } from "../../testing/expo-router-stand-in";
import { orderTicketModel } from "./booking-ticket-model";
import { focusGained, orderStatusAtoms } from "./order-status-state";
import { PaymentRetryOutcome, paymentRetryRefusal } from "./payment-recovery";
import { paymentRetryRefusalMessage } from "./payment-recovery-copy";
import type { ReservationOrder } from "./status-refresh";

const navigation = { isFocused: () => true };
const router = { push: mock((_href: unknown) => undefined) };
mock.module("expo-router", () =>
  expoRouterStandIn({
    useFocusEffect: (effect: () => undefined | (() => void)) =>
      useEffect(effect, [effect]),
    useNavigation: () => navigation,
    useRouter: () => router,
  })
);

const { usePaymentRecovery } = await import("./use-payment-recovery");
const { container, render } = clientRoot();

/** What the ticket reads from the hook, and the press of its retry button. */
function Ticket({
  order,
  onCheckAgain,
}: {
  readonly order: ReservationOrder;
  readonly onCheckAgain: () => void;
}) {
  const recovery = usePaymentRecovery(
    order,
    { selection: { family: "cowork", date: "2099-01-01", tier: "open-space" } },
    { onCheckAgain, onPaymentPageLeft: () => undefined }
  );
  return (
    <>
      <button type="button" onClick={recovery.retry} />
      <button type="button" name="resume" onClick={recovery.resume} />
      <p>{recovery.notice}</p>
      {recovery.offer.retryRefused ? <hr /> : null}
      <output>
        {orderTicketModel(order, "checking", recovery.offer).stub._tag}
      </output>
    </>
  );
}

test.each([...CustomerPaymentRetryRefusedReason.literals])(
  "a refused retry (%s) shows why until the order's status moves on",
  async (reason) => {
    const { registry, workspace } = makeFakeCustomerData();
    workspace.paymentRetry = reason;
    const failed = workspace.data.orders.get(
      sampleDeskOrderId("payment_failed")
    )?.state;
    if (!failed) throw new Error("The sample has no failed order.");
    let checks = 0;
    const show = (order: ReservationOrder) =>
      render(
        <RegistryContext.Provider value={registry}>
          <AppLocaleProvider locale="en-US">
            <Ticket
              order={order}
              onCheckAgain={() => {
                checks += 1;
              }}
            />
          </AppLocaleProvider>
        </RegistryContext.Provider>
      );
    const notice = () => container().querySelector("p")?.textContent;
    try {
      await show(failed);
      await act(async () => {
        container().querySelector("button")?.click();
        await Effect.runPromise(
          eventually(() => checks > 0).pipe(Effect.andThen(quietly))
        );
      });

      expect(notice()).toBe(paymentRetryRefusalMessage(reason, "en-US"));
      // Booking anew is offered only for an order without a payment.
      expect(container().querySelector("hr") !== null).toBe(
        PaymentRetryOutcome.$is("BookAgain")(paymentRetryRefusal(reason))
      );

      // The same status read again keeps the notice; a new one replaces it.
      await show({ ...failed });
      expect(notice()).not.toBe("");
      await show({ ...failed, status: "pending" });
      expect(notice()).toBe("");
    } finally {
      await render(null);
      registry.dispose();
    }
  }
);

/** The ticket of an order as its status screen reads it. */
function LiveTicket({
  orderId,
}: {
  readonly orderId: ReservationOrder["orderId"];
}) {
  const status = Option.getOrUndefined(
    AsyncResult.value(useAtomValue(orderStatusAtoms.status(orderId)))
  );
  const readAgain = useAtomSet(orderStatusAtoms.refreshRequests(orderId));
  return status ? (
    <Ticket
      order={status.order}
      onCheckAgain={() => readAgain((taps) => taps + 1)}
    />
  ) : null;
}

const hour = 60 * 60_000;

describe("a held order's ticket, by the server's clock", () => {
  const orderId = sampleDeskOrderId("created");

  /** Shows the order with `left` until its hold ends, the device's clock off by `skew`. */
  const open = async (skew: number, left: number) => {
    const { registry, workspace } = makeFakeCustomerData();
    const serverNow = () => new Date(Date.now() - skew);
    workspace.holdNow = serverNow;
    const order = workspace.data.orders.get(orderId);
    if (!order) throw new Error("The sample has no held order.");
    /** What the server says of the order from now on. */
    const answer = (answered: Partial<ReservationOrder>) => {
      const orders = new Map(workspace.data.orders);
      const known = orders.get(orderId) ?? order;
      const state = { ...known.state, ...answered } as typeof known.state;
      orders.set(orderId, { ...known, state });
      workspace.data = { ...workspace.data, orders };
    };
    answer({
      holdExpiresAt: new Date(serverNow().getTime() + left).toISOString(),
    });
    registry.update(
      orderStatusAtoms.focus(orderId),
      focusGained("normal", Symbol())
    );
    const reads = () =>
      workspace.calls.filter((call) => call === "getReservationStatus").length;
    const shown = () => container().querySelector("output")?.textContent;
    // A hold's seconds are real ones here.
    const until = (check: () => boolean) =>
      act(async () => {
        const deadline = Date.now() + 4000;
        while (!check()) {
          if (Date.now() > deadline) {
            throw new Error(`still ${shown()} after ${reads()} reads`);
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        await Effect.runPromise(quietly);
      });
    await render(
      <RegistryContext.Provider value={registry}>
        <AppLocaleProvider locale="en-US">
          <LiveTicket orderId={orderId} />
        </AppLocaleProvider>
      </RegistryContext.Provider>
    );
    await until(() => shown() !== undefined);
    return {
      workspace,
      answer,
      reads,
      shown,
      until,
      readAgain: () =>
        act(async () =>
          registry.set(
            orderStatusAtoms.refreshRequests(orderId),
            registry.get(orderStatusAtoms.refreshRequests(orderId)) + 1
          )
        ),
      close: async () => {
        await render(null);
        registry.dispose();
      },
    };
  };

  test.each([
    ["an hour fast", hour],
    ["an hour slow", -hour],
  ] as const)("a clock %s leaves a running hold held", async (_, skew) => {
    const ticket = await open(skew, 5 * 60_000);
    try {
      await ticket.until(() => ticket.shown() === "Held");
      // A clock tick later it still is.
      await act(() => new Promise((resolve) => setTimeout(resolve, 1100)));
      expect(ticket.shown()).toBe("Held");
      expect(ticket.reads()).toBe(1);
    } finally {
      await ticket.close();
    }
  });

  test.each([
    ["an hour fast", hour],
    ["an hour slow", -hour],
  ] as const)(
    "a clock %s: at zero the order is read, and books again only once released",
    async (_, skew) => {
      const ticket = await open(skew, 300);
      try {
        // The server hasn't released it yet, so nothing else is offered.
        await ticket.until(
          () => ticket.shown() === "Steps" && ticket.reads() === 2
        );

        // A read that fails settles nothing either.
        ticket.workspace.fail("getReservationStatus", "service-unavailable");
        await ticket.readAgain();
        await ticket.until(() => ticket.reads() === 3);
        expect(ticket.shown()).toBe("Steps");

        ticket.answer({ status: "cancelled", reservationCancelled: true });
        await ticket.readAgain();
        await ticket.until(() => ticket.shown() === "BookAgain");
      } finally {
        await ticket.close();
      }
    }
  );

  test("an order paid as its time ran out never offers to book again", async () => {
    const ticket = await open(0, 300);
    try {
      ticket.answer({ status: "fulfilled", paymentStatus: "paid" });
      await ticket.until(() => ticket.reads() === 2);
      expect(ticket.shown()).not.toBe("BookAgain");
    } finally {
      await ticket.close();
    }
  });
});

test("a kept checkout pressed twice opens once", async () => {
  const checkout = await makeFakeCheckout();
  const { registry, workspace } = checkout;
  const state = workspace.data.orders.get(sampleDeskOrderId("created"))?.state;
  if (!state) throw new Error("The sample has no held order.");
  const { orderId } = state;
  const started = startPaymentRetry(
    {
      checkoutSessionId: "session-1",
      locale: "en-US",
      selection: checkout.request().selection,
      advertisedPriceToken: "",
      rememberedReferralCode: Option.none(),
    },
    {
      status: "ready",
      orderId,
      payStateToken: "token",
      expiresAt: "2099-01-01T00:00:00.000Z",
      holdExpiresAt: "2099-01-01T00:00:00.000Z",
      summary: checkout.request().quote.summary,
      earlyPerformanceConsent: {
        required: false,
        requiredFrom: "2099-01-01T00:00:00.000Z",
      },
    },
    {
      bookingFor: "self",
      contact: { name: "Alex Sample", email: testEmailAddress("alex") },
      billing: { purpose: "personal", invoice: "none" },
    }
  ).state;
  if (started._tag !== "Review") throw new Error("expected a review");
  registry.set(
    heldReviewAtom,
    Option.some({ request: checkout.request(), review: started })
  );
  router.push.mockClear();
  try {
    await render(
      <RegistryContext.Provider value={registry}>
        <AppLocaleProvider locale="en-US">
          <Ticket order={state} onCheckAgain={() => undefined} />
        </AppLocaleProvider>
      </RegistryContext.Provider>
    );
    await act(async () => {
      const resume = container().querySelector<HTMLElement>("[name=resume]");
      resume?.click();
      resume?.click();
    });
    expect(router.push).toHaveBeenCalledTimes(1);
  } finally {
    await render(null);
    checkout.dispose();
  }
});
