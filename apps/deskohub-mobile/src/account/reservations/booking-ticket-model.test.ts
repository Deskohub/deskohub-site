import { describe, expect, test } from "bun:test";
import { CustomerOrderStatus } from "@deskohub/workspace-customer-api";
import { Duration, Option } from "effect";
import {
  bookingTicketOf,
  type OrderChecking,
  orderCheckingOf,
  orderTicketModel,
  type PaymentRecovery,
  type TicketStub,
} from "./booking-ticket-model";
import { AutomaticRefresh } from "./status-refresh-rules";

const statuses = CustomerOrderStatus.literals;
const checkings: ReadonlyArray<OrderChecking> = ["checking", "stopped"];

const stepsOf = (stub: TicketStub) =>
  stub._tag === "Steps"
    ? stub.steps.map(({ name, state }) => `${name}:${state}`)
    : [];
const actionOf = (stub: TicketStub) =>
  stub._tag === "Steps" ? Option.getOrUndefined(stub.action) : stub._tag;

const noRecovery: PaymentRecovery = {
  pageReopenable: false,
  retryRefused: false,
};
const reopenable: PaymentRecovery = { ...noRecovery, pageReopenable: true };
const retryRefused: PaymentRecovery = { ...noRecovery, retryRefused: true };
const awaiting = bookingTicketOf("pending", "checking");

describe("bookingTicketOf", () => {
  test("dims and labels a failed, expired, cancelled or refunded booking as Not booked", () => {
    const notBooked: ReadonlyArray<CustomerOrderStatus> = [
      "payment_failed",
      "cancelled",
      "expired",
      "late_payment_refund",
    ];
    for (const checking of checkings) {
      for (const status of statuses) {
        const ticket = bookingTicketOf(status, checking);
        const expected = notBooked.includes(status);
        expect(ticket.dim).toBe(expected);
        expect(ticket.badge === "not-booked").toBe(expected);
      }
    }
  });

  test("an order without a booking names its reason and offers Book again once a retry is refused", () => {
    for (const [status, reason] of [
      ["payment_failed", "payment-failed"],
      ["expired", "time-ran-out"],
      ["cancelled", "cancelled"],
      ["late_payment_refund", "refund"],
    ] as const) {
      const ticket = bookingTicketOf(status, "checking", retryRefused);
      expect(ticket.badge).toBe("not-booked");
      expect(ticket.reason).toEqual(Option.some(reason));
      expect(ticket.stub).toEqual({
        _tag: "BookAgain",
        note: status === "late_payment_refund" ? "refund" : undefined,
      });
      expect(ticket.followUp).toBe("contact");
      expect(ticket.price).toBe(
        status === "late_payment_refund" ? "being-refunded" : "not-charged"
      );
    }
  });

  test("a confirmed order shows the PIN action and the quiet rows", () => {
    expect(bookingTicketOf("fulfilled", "checking")).toMatchObject({
      badge: "confirmed",
      reason: Option.none(),
      price: "paid",
      stub: { _tag: "AccessPin" },
      followUp: "more-actions",
    });
    // A late email is still a booking, with the reason beside the badge.
    expect(bookingTicketOf("paid_delivery_delayed", "checking")).toMatchObject({
      badge: "confirmed",
      reason: Option.some("email-late"),
      stub: { _tag: "AccessPin" },
    });
  });

  test("a payment under way shows the steps while the screen checks", () => {
    const ticket = bookingTicketOf("pending", "checking");
    expect(ticket.badge).toBe("pending");
    expect(stepsOf(ticket.stub)).toEqual([
      "payment:running",
      "confirm:todo",
      "pin:todo",
    ]);
    expect(actionOf(ticket.stub)).toBeUndefined();
  });

  test("checks that stop before the payment confirms ask to check again", () => {
    const stopped = bookingTicketOf("pending", "stopped");
    expect(stopped).toEqual(
      bookingTicketOf("payment_pending_delayed", "checking")
    );
    expect(stopped.badge).toBe("attention");
    expect(stepsOf(stopped.stub)[0]).toBe("payment:warning");
    expect(actionOf(stopped.stub)).toBe("check-again");
    expect(stopped.followUp).toBe("contact");
  });

  test("an unpaid order offers its payment page only while the server can reopen it", () => {
    for (const status of ["created", "pending"] as const) {
      const open = bookingTicketOf(status, "checking", reopenable);
      expect(open.badge).toBe("pending");
      expect(actionOf(open.stub)).toBe("payment-page");
      expect(stepsOf(open.stub)).toEqual(stepsOf(awaiting.stub));
      for (const checking of checkings) {
        expect(
          actionOf(bookingTicketOf(status, checking, noRecovery).stub)
        ).not.toBe("payment-page");
      }
    }
  });

  test("once checking stops, the warning and Check again stand even if the page could be reopened", () => {
    expect(bookingTicketOf("pending", "stopped", reopenable)).toEqual(
      bookingTicketOf("pending", "stopped", noRecovery)
    );
    expect(
      actionOf(bookingTicketOf("pending", "stopped", reopenable).stub)
    ).toBe("check-again");
  });

  test("a failed, cancelled or expired payment offers the retry until it is refused", () => {
    for (const status of ["payment_failed", "cancelled", "expired"] as const) {
      const offered = bookingTicketOf(status, "checking", noRecovery);
      expect(offered.badge).toBe("not-booked");
      expect(offered.stub).toEqual({ _tag: "RetryPayment" });
      expect(bookingTicketOf(status, "stopped", retryRefused).stub).toEqual({
        _tag: "BookAgain",
        note: undefined,
      });
    }
    // A refund books again.
    expect(
      bookingTicketOf("late_payment_refund", "checking", noRecovery).stub._tag
    ).toBe("BookAgain");
  });

  test("confirmation under way moves through the steps", () => {
    expect(
      stepsOf(bookingTicketOf("paid_waiting_fulfillment", "checking").stub)
    ).toEqual(["payment:done", "confirm:running", "pin:todo"]);
    expect(
      stepsOf(bookingTicketOf("paid_awaiting_delivery", "checking").stub)
    ).toEqual(["payment:done", "confirm:done", "pin:running"]);
    expect(
      actionOf(bookingTicketOf("paid_waiting_fulfillment", "stopped").stub)
    ).toBe("check-again");
  });

  test("a late payment under review shows the manual check and Contact us", () => {
    const ticket = bookingTicketOf("late_payment_review", "checking");
    expect(ticket.badge).toBe("attention");
    expect(stepsOf(ticket.stub)).toEqual([
      "payment:done",
      "manual-check:warning",
      "booking-or-refund:todo",
    ]);
    expect(actionOf(ticket.stub)).toBe("contact");
  });

  test("a confirmation that failed or is late asks to contact us", () => {
    for (const status of [
      "paid_fulfillment_delayed",
      "fulfillment_failed",
    ] as const) {
      const ticket = bookingTicketOf(status, "stopped");
      expect(ticket.badge).toBe("attention");
      expect(actionOf(ticket.stub)).toBe("contact");
    }
  });

  test("a pending decline keeps the normal checking steps but never reopens a card", () => {
    for (const recovery of [noRecovery, reopenable, retryRefused]) {
      const ticket = bookingTicketOf("pending", "checking", recovery, true);
      expect(ticket.badge).toBe("pending");
      expect(ticket.reason).toEqual(Option.some("card-declined"));
      expect(stepsOf(ticket.stub)).toEqual(stepsOf(awaiting.stub));
      expect(actionOf(ticket.stub)).toBeUndefined();
      expect(ticket.followUp).toBe("none");
      expect(ticket.price).toBe("none");
    }
  });

  test("an overdue decline keeps support available but waits for automatic checks before offering a manual one", () => {
    const ticket = bookingTicketOf(
      "payment_pending_delayed",
      "checking",
      noRecovery,
      true
    );
    expect(ticket.badge).toBe("attention");
    expect(ticket.reason).toEqual(Option.some("card-declined"));
    expect(ticket.followUp).toBe("contact");
    expect(actionOf(ticket.stub)).toBeUndefined();
  });

  test("after automatic checks stop a decline allows a status check and support", () => {
    for (const ticket of [
      bookingTicketOf("pending", "stopped", noRecovery, true),
      bookingTicketOf("pending", "stopped", reopenable, true),
      bookingTicketOf("payment_pending_delayed", "stopped", reopenable, true),
    ]) {
      expect(ticket.badge).toBe("attention");
      expect(ticket.reason).toEqual(Option.some("card-declined"));
      expect(actionOf(ticket.stub)).toBe("check-again");
      expect(ticket.followUp).toBe("contact");
      expect(ticket.price).toBe("none");
      expect(ticket.stub).toMatchObject({
        _tag: "Steps",
        steps: [
          {
            name: "payment",
            state: "warning",
            note: Option.some("card-declined-unconfirmed"),
          },
          { name: "confirm", state: "todo" },
          { name: "pin", state: "todo" },
        ],
      });
    }
  });

  test("a missing reopen link alone keeps the ordinary pending message", () => {
    for (const checking of checkings) {
      const ticket = bookingTicketOf("pending", checking, noRecovery);
      expect(ticket.reason).toEqual(Option.none());
      if (ticket.stub._tag !== "Steps")
        throw new Error("Missing booking progress");
      expect(ticket.stub.steps[0]?.note).toEqual(
        checking === "checking"
          ? Option.none()
          : Option.some("payment-unconfirmed")
      );
    }
  });

  test("ignores cardDeclined on every status outside pending and payment_pending_delayed", () => {
    for (const status of statuses) {
      if (status === "pending" || status === "payment_pending_delayed") {
        continue;
      }
      for (const checking of checkings) {
        for (const recovery of [
          noRecovery,
          reopenable,
          retryRefused,
        ] as const) {
          expect(bookingTicketOf(status, checking, recovery, true)).toEqual(
            bookingTicketOf(status, checking, recovery, false)
          );
        }
      }
    }
  });
});

describe("orderCheckingOf", () => {
  test("a screen still scheduled, or stopped because the order settled, is checking", () => {
    expect(
      orderCheckingOf(AutomaticRefresh.After({ delay: Duration.seconds(3) }))
    ).toBe("checking");
    expect(
      orderCheckingOf(AutomaticRefresh.Stopped({ reason: "settled" }))
    ).toBe("checking");
  });

  test("any other stop before the order settled is stopped", () => {
    for (const reason of [
      "budget",
      "exhausted",
      "limited",
      "failed",
    ] as const) {
      expect(orderCheckingOf(AutomaticRefresh.Stopped({ reason }))).toBe(
        "stopped"
      );
    }
  });
});

describe("orderTicketModel", () => {
  const refundAmount = { value: 55_000, exponent: 2, currency: "CZK" };
  const withdrawal = { refundAmount, submittedAt: "2026-11-18T09:00:00Z" };

  test("shows the withdrawal and refund even once the reservation is cancelled", () => {
    for (const status of statuses)
      for (const checking of checkings)
        expect(
          orderTicketModel(
            {
              status,
              paymentStatus: "paid",
              fulfillmentStatus: "fulfilled",
              ...(status === "cancelled" && { reservationCancelled: true }),
              withdrawal,
            },
            checking
          )
        ).toEqual({
          badge: "withdrawn",
          reason: Option.none(),
          price: "paid",
          stub: { _tag: "Withdrawn", refundAmount },
          followUp: "more-actions",
          dim: true,
        });
  });

  test("keeps a confirmed booking's PIN and names its outstanding new access details", () => {
    for (const [fulfillmentStatus, reason] of [
      ["not_started", "access-pending"],
      ["processing", "access-pending"],
      ["awaiting_delivery", "access-pending"],
      ["failed", "access-failed"],
    ] as const) {
      expect(
        orderTicketModel(
          { status: "fulfilled", paymentStatus: "paid", fulfillmentStatus },
          "checking"
        )
      ).toEqual({
        ...bookingTicketOf("fulfilled", "checking"),
        reason: Option.some(reason),
      });
    }
  });

  test("shows a cancelled booking as cancelled whatever its access details", () => {
    expect(
      orderTicketModel(
        {
          status: "cancelled",
          paymentStatus: "paid",
          fulfillmentStatus: "failed",
          reservationCancelled: true,
        },
        "checking"
      ).badge
    ).toBe("cancelled");
  });

  test("books again, never retries, an order released at an unfinished bank step", () => {
    for (const status of ["cancelled", "expired"] as const) {
      const ticket = orderTicketModel(
        {
          status,
          paymentStatus: status,
          fulfillmentStatus: "not_started",
          paymentRetryUnavailable: true,
          paymentUnfinishedAtBankStep: true,
        },
        "checking",
        noRecovery
      );
      expect(ticket.badge).toBe("not-booked");
      expect(ticket.stub).toEqual({
        _tag: "BookAgain",
        note: "unfinished-bank-step",
      });
      // Money can still arrive on it, so it never says it wasn't charged.
      expect(ticket.price).toBe("none");
    }
  });

  test("books again, never retries, an order a bank transfer could still pay", () => {
    for (const status of ["payment_failed", "cancelled", "expired"] as const) {
      const order = {
        status,
        paymentStatus: "failed",
        fulfillmentStatus: "not_started",
      } as const;
      const retryable = orderTicketModel(order, "checking", noRecovery);
      expect(retryable.stub).toEqual({ _tag: "RetryPayment" });

      expect(
        orderTicketModel(
          { ...order, paymentRetryUnavailable: true },
          "checking",
          noRecovery
        )
      ).toEqual({
        ...retryable,
        // A transfer may be on its way, so it never says nothing was charged.
        price: "none",
        stub: { _tag: "BookAgain", note: "transfer-may-arrive" },
      });
    }
  });

  test("shows any other order by its status", () => {
    for (const status of statuses)
      for (const checking of checkings)
        expect(
          orderTicketModel(
            { status, paymentStatus: "paid", fulfillmentStatus: "fulfilled" },
            checking,
            noRecovery
          )
        ).toEqual(bookingTicketOf(status, checking, noRecovery));
  });

  test("a settled payment supersedes a stale card decline", () => {
    const paid = {
      status: "pending",
      paymentStatus: "paid",
      fulfillmentStatus: "not_started",
    } as const;
    expect(
      orderTicketModel({ ...paid, cardDeclined: true }, "checking")
    ).toEqual(orderTicketModel(paid, "checking"));
  });

  test("withdrawal and cancellation supersede card decline", () => {
    for (const status of ["pending", "payment_pending_delayed"] as const) {
      const order = {
        status,
        paymentStatus: "pending",
        fulfillmentStatus: "not_started",
        cardDeclined: true,
      } as const;
      for (const checking of checkings) {
        expect(orderTicketModel(order, checking)).toEqual(
          bookingTicketOf(status, checking, noRecovery, true)
        );
        expect(
          orderTicketModel({ ...order, withdrawal }, checking)
        ).toMatchObject({
          badge: "withdrawn",
          reason: Option.none(),
          stub: { _tag: "Withdrawn", refundAmount },
        });
        expect(
          orderTicketModel({ ...order, reservationCancelled: true }, checking)
        ).toMatchObject({
          badge: "cancelled",
          reason: Option.none(),
          stub: { _tag: "BookAgain", note: undefined },
        });
      }
    }
  });
});
