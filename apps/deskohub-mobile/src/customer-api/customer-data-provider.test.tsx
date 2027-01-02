import { expect, mock, test } from "bun:test";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { act, useContext } from "react";
import { openOrdersAtom } from "../booking/checkout/open-orders";
import { makeFakeCheckout } from "../booking/testing/fake-checkout";
import { sampleHeldOrder } from "../booking/testing/sample-held-order";
import { clientRoot } from "../testing/client-root";
import {
  fakeCustomerDataLayer,
  makeFakeDevice,
} from "./testing/fake-customer-data";
import { FakeWorkspace } from "./testing/fake-workspace";

// Bun can't load the live layer's native modules.
mock.module("./customer-data-live", () => ({
  liveCustomerDataLayer: () =>
    fakeCustomerDataLayer({
      workspace: FakeWorkspace.forKind("linked"),
      device: makeFakeDevice(),
    }),
}));
mock.module("./sample-data-banner", () => ({ SampleDataBanner: () => null }));
const { CustomerDataProvider } = await import("./customer-data-provider");
const { container, render } = clientRoot();

let registry: React.ContextType<typeof RegistryContext> | undefined;
function HeldOrders() {
  registry = useContext(RegistryContext);
  return <output>{[...useAtomValue(openOrdersAtom).keys()].join()}</output>;
}

const signedInAs = (accountId: string, sessionId = accountId) => (
  <CustomerDataProvider
    accountId={accountId}
    sessionId={sessionId}
    sessionStartedAt={0}
  >
    <HeldOrders />
  </CustomerDataProvider>
);

test.each([
  ["signing out", null],
  ["switching the account", signedInAs("account-2")],
] as const)(
  "no held checkout outlives %s, even for the same account later",
  async (_, next) => {
    const checkout = await makeFakeCheckout();
    const shown = () => container().querySelector("output")?.textContent ?? "";
    try {
      await render(signedInAs("account-1"));
      await act(async () => {
        registry?.set(
          openOrdersAtom,
          new Map(
            ["order-1", "order-2"].map((orderId) => [
              orderId,
              sampleHeldOrder(checkout, orderId),
            ])
          )
        );
      });
      await render(signedInAs("account-1", "session-2"));
      expect(shown()).toBe("order-1,order-2");

      await render(next);
      expect(shown()).toBe("");
      await render(signedInAs("account-1"));
      expect(shown()).toBe("");
    } finally {
      await render(null);
      checkout.dispose();
    }
  }
);
