import { describe, expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import {
  type CustomerCheckout,
  CustomerPaymentPageClosedReason,
  type CustomerPaymentRetryDetails,
  CustomerPaymentRetryRefusedReason,
  CustomerReservationOrderId,
} from "@deskohub/workspace-customer-api";
import { Effect, Exit, Layer, Option } from "effect";
import type { WebBrowserAuthSessionResult } from "expo-web-browser";
import {
  PaymentBrowser,
  type PaymentBrowserResult,
} from "../../booking/payment-browser.service";
import {
  pricedLines,
  sampleSummary,
} from "../../booking/testing/sample-booking-catalog";
import { CustomerSessionCheck } from "../../customer-api/customer-api.service";
import {
  makeFakeCustomerData,
  settle,
} from "../../customer-api/testing/customer-data-test-registry";
import { fakeCustomerApiLayer } from "../../customer-api/testing/fake-customer-data";
import { FakeWorkspace } from "../../customer-api/testing/fake-workspace";
import { sampleDeskOrderId } from "../../customer-api/testing/sample-fixtures";
import { WorkspaceClock } from "../../customer-api/workspace-clock";
import { orderStatusAtoms } from "./order-status-state";
import {
  bookedSelectionOf,
  PaymentPageOutcome,
  PaymentRecoveryFailed,
  PaymentRetryOutcome,
  paymentRetryRefusal,
  reopenPaymentPage,
  retryPayment,
  retryPaymentAtom,
} from "./payment-recovery";

const orderId = sampleDeskOrderId("payment_failed");
const reopenOwnedPaymentPage = (id = orderId) =>
  reopenPaymentPage(id, () => true);

const retriedDetails: CustomerPaymentRetryDetails = {
  bookingFor: "someone-else",
  contact: { name: "Synthetic Guest", email: testEmailAddress("guest") },
  billing: { purpose: "personal", invoice: "none" },
};

const retried: CustomerCheckout = {
  status: "ready",
  orderId,
  payStateToken: "pay-state-retry",
  expiresAt: "2026-11-20T10:30:00.000Z",
  holdExpiresAt: "2026-11-20T10:10:00.000Z",
  summary: sampleSummary({
    lines: pricedLines({
      family: "cowork",
      tier: "open-space",
      date: "2026-11-26",
    }),
  }),
  earlyPerformanceConsent: {
    required: false,
    requiredFrom: "2026-11-26T00:00:00.000Z",
  },
};

/** Runs `effect` against the fake Workspace, the payment page answering `result`. */
const harness = (result: PaymentBrowserResult = "returned") => {
  const workspace = FakeWorkspace.forKind("linked");
  const opened: Array<readonly [string, string]> = [];
  const layer = Layer.mergeAll(
    fakeCustomerApiLayer(workspace),
    WorkspaceClock.Default,
    Layer.succeed(CustomerSessionCheck, { recheck: Effect.void }),
    PaymentBrowser.fromAuthSession((url, redirectUrl) => {
      opened.push([url, redirectUrl]);
      return Promise.resolve(
        (result === "returned"
          ? { type: "success", url: redirectUrl }
          : { type: "dismiss" }) as WebBrowserAuthSessionResult
      );
    })
  );
  const run = <A, E>(
    effect: Effect.Effect<A, E, Layer.Success<typeof layer>>
  ) => Effect.runPromiseExit(effect.pipe(Effect.provide(layer)));
  return { workspace, opened, run };
};

describe("reopenPaymentPage", () => {
  test.each(["returned", "dismissed"] as const)(
    "opens the page the server hands back, returning to the order's status (%s)",
    async (result) => {
      const { workspace, opened, run } = harness(result);
      workspace.paymentPage = { url: "https://gateway.example.test/pay/1" };
      const exit = await run(reopenOwnedPaymentPage());
      expect(exit).toEqual(Exit.succeed(PaymentPageOutcome.Opened({ result })));
      expect(opened).toEqual([
        [
          "https://gateway.example.test/pay/1",
          `deskohub://reservations/${orderId}?after=payment`,
        ],
      ]);
    }
  );

  test("does not open a URL that arrives after the booking loses ownership", async () => {
    const { workspace, opened, run } = harness();
    workspace.paymentPage = { url: "https://gateway.example.test/pay/1" };
    const ownsAttempt = () => !workspace.calls.includes("reopenPaymentPage");

    expect(ownsAttempt()).toBe(true);
    const exit = await run(reopenPaymentPage(orderId, ownsAttempt));
    expect(ownsAttempt()).toBe(false);
    expect(exit).toEqual(Exit.succeed(PaymentPageOutcome.Abandoned()));
    expect(opened).toEqual([]);
  });

  test.each([...CustomerPaymentPageClosedReason.literals])(
    "a page the server won't reopen (%s) opens nothing and says why",
    async (reason) => {
      const { workspace, opened, run } = harness();
      workspace.paymentPage = reason;
      const exit = await run(reopenOwnedPaymentPage());
      expect(exit).toEqual(Exit.succeed(PaymentPageOutcome.Closed({ reason })));
      expect(opened).toEqual([]);
    }
  );

  test("an order that isn't the account's is not found", async () => {
    const { run } = harness();
    const exit = await run(
      reopenOwnedPaymentPage(
        CustomerReservationOrderId.make("sample-order-unknown")
      )
    );
    expect(exit).toEqual(Exit.succeed(PaymentPageOutcome.NotFound()));
  });

  test("an unavailable service is a retryable failure", async () => {
    const { workspace, opened, run } = harness();
    workspace.paymentPage = { url: "https://gateway.example.test/pay/1" };
    workspace.fail("reopenPaymentPage", "service-unavailable");
    const exit = await run(reopenOwnedPaymentPage());
    expect(exit).toEqual(
      Exit.fail(new PaymentRecoveryFailed({ kind: "service_unavailable" }))
    );
    expect(opened).toEqual([]);
  });
});

describe("retryPayment", () => {
  test.each(["ready", "price_review"] as const)(
    "hands back the order's checkout and kept details to confirm and pay (%s)",
    async (status) => {
      const { workspace, run } = harness();
      const checkout: CustomerCheckout =
        status === "ready"
          ? retried
          : {
              ...retried,
              status,
              priceReview: {
                changedKeys: { sectionKeys: ["total"], itemKeys: [] },
              },
            };
      workspace.paymentRetry = { ...checkout, details: retriedDetails };
      const exit = await run(retryPayment(orderId, "en-US"));
      expect(exit).toEqual(
        Exit.succeed(
          PaymentRetryOutcome.Checkout({ checkout, details: retriedDetails })
        )
      );
    }
  );

  test.each([...CustomerPaymentRetryRefusedReason.literals])(
    "a refused retry (%s) says what is left to do",
    async (reason) => {
      const { workspace, run } = harness();
      workspace.paymentRetry = reason;
      const exit = await run(retryPayment(orderId, "en-US"));
      expect(exit).toEqual(Exit.succeed(paymentRetryRefusal(reason)));
    }
  );

  test("a booking open below the checkout is read afresh once its order is held again", async () => {
    const { registry, workspace } = makeFakeCustomerData("linked");
    const openBooking = orderStatusAtoms.focus(orderId);
    registry.mount(openBooking);
    const { session } = registry.get(openBooking);
    registry.mount(retryPaymentAtom);

    workspace.paymentRetry = "spot_unavailable";
    registry.set(retryPaymentAtom, { orderId, locale: "en-US" });
    await settle(registry, retryPaymentAtom);
    expect(registry.get(openBooking).session).toBe(session);

    workspace.paymentRetry = { ...retried, details: retriedDetails };
    registry.set(retryPaymentAtom, { orderId, locale: "en-US" });
    await settle(registry, retryPaymentAtom);
    expect(registry.get(openBooking).session).toBe(session + 1);
    registry.dispose();
  });

  test("an unavailable service is a retryable failure", async () => {
    const { workspace, run } = harness();
    workspace.paymentRetry = { ...retried, details: retriedDetails };
    workspace.fail("retryPayment", "service-unavailable");
    const exit = await run(retryPayment(orderId, "en-US"));
    expect(exit).toEqual(
      Exit.fail(new PaymentRecoveryFailed({ kind: "service_unavailable" }))
    );
  });
});

describe("paymentRetryRefusal", () => {
  const withPayment = [
    "payment_settling",
    "payment_in_progress",
    "paid",
    "late_payment",
  ] as const;

  test.each(withPayment)(
    "an order with a payment (%s) is checked later, never booked again",
    (reason) => {
      expect(paymentRetryRefusal(reason)).toEqual(
        PaymentRetryOutcome.CheckLater({ reason })
      );
    }
  );

  test("every other refusal books the same selection again", () => {
    for (const reason of CustomerPaymentRetryRefusedReason.literals) {
      if (withPayment.some((paid) => paid === reason)) continue;
      expect(paymentRetryRefusal(reason)).toEqual(
        PaymentRetryOutcome.BookAgain({ reason })
      );
    }
  });
});

describe("bookedSelectionOf", () => {
  test("takes the order's own selection first", () => {
    expect(
      bookedSelectionOf(
        { bookedSelection: "order" },
        Option.some({ bookedSelection: "saved" })
      )
    ).toBe("order");
  });

  test("falls back to the saved reservation's selection once the order dropped it", () => {
    expect(
      bookedSelectionOf<string>({}, Option.some({ bookedSelection: "saved" }))
    ).toBe("saved");
    expect(bookedSelectionOf<string>({}, Option.none())).toBeUndefined();
  });
});
