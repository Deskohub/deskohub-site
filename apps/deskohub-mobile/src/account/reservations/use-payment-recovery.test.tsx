import { expect, mock, test } from "bun:test";
import { CustomerPaymentRetryRefusedReason } from "@deskohub/workspace-customer-api";
import { RegistryContext } from "@effect/atom-react";
import { Effect } from "effect";
import { act, useEffect } from "react";
import { makeFakeCustomerData } from "../../customer-api/testing/customer-data-test-registry";
import { sampleDeskOrderId } from "../../customer-api/testing/sample-fixtures";
import { AppLocaleProvider } from "../../i18n/locale-context";
import { clientRoot } from "../../testing/client-root";
import { eventually, quietly } from "../../testing/eventually";
import { expoRouterStandIn } from "../../testing/expo-router-stand-in";
import { PaymentRetryOutcome, paymentRetryRefusal } from "./payment-recovery";
import { paymentRetryRefusalMessage } from "./payment-recovery-copy";
import type { ReservationOrder } from "./status-refresh";

const navigation = { isFocused: () => true };
mock.module("expo-router", () =>
  expoRouterStandIn({
    useFocusEffect: (effect: () => undefined | (() => void)) =>
      useEffect(effect, [effect]),
    useNavigation: () => navigation,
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
      <p>{recovery.notice}</p>
      {recovery.offer.retryRefused ? <hr /> : null}
      <output>{recovery.offer.holdEnded ? "ended" : "held"}</output>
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

test("reads a held order again, once, as its hold runs out on screen", async () => {
  const { registry, workspace } = makeFakeCustomerData();
  const created = workspace.data.orders.get(
    sampleDeskOrderId("created")
  )?.state;
  if (!created) throw new Error("The sample has no held order.");
  let checks = 0;
  const show = (left: number) =>
    render(
      <RegistryContext.Provider value={registry}>
        <AppLocaleProvider locale="en-US">
          <Ticket
            order={{
              ...created,
              holdExpiresAt: new Date(Date.now() + left).toISOString(),
            }}
            onCheckAgain={() => {
              checks += 1;
            }}
          />
        </AppLocaleProvider>
      </RegistryContext.Provider>
    );
  const shown = () => container().querySelector("output")?.textContent;
  try {
    await show(200);
    expect(shown()).toBe("held");
    await act(async () => {
      await Effect.runPromise(
        eventually(() => checks > 0).pipe(Effect.andThen(quietly))
      );
    });
    expect(shown()).toBe("ended");
    expect(checks).toBe(1);

    // Opened after the hold, the order is as just read: nothing to repeat.
    await show(-1000);
    expect(shown()).toBe("ended");
    expect(checks).toBe(1);
  } finally {
    await render(null);
    registry.dispose();
  }
});
