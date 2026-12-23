import { expect, mock, test } from "bun:test";
import type { CustomerPassPurchaseStatus } from "@deskohub/workspace-customer-api";
import { RegistryContext } from "@effect/atom-react";
import { Effect } from "effect";
import { act, type ReactNode, useEffect } from "react";
import { makeFakeCustomerData } from "../../../customer-api/testing/customer-data-test-registry";
import { AppLocaleProvider } from "../../../i18n/locale-context";
import { formatMoney } from "../../../i18n/money-format";
import { clientRoot } from "../../../testing/client-root";
import { eventually, quietly } from "../../../testing/eventually";
import { expoRouterStandIn } from "../../../testing/expo-router-stand-in";

mock.module("expo-router", () =>
  expoRouterStandIn({
    useFocusEffect: (effect: () => undefined | (() => void)) =>
      useEffect(effect, [effect]),
  })
);
mock.module("../../../auth/auth-client", () => ({
  apiOrigin: "https://workspace.deskohub.example",
}));
mock.module("../../../ui/scroll-screen", () => ({
  ScrollScreen: ({ children }: { readonly children: ReactNode }) => children,
}));
// The pay button's label leaves the amount out in German, so the total has
// to stand on its own; without the button nothing else shows it.
const controls = await import("../../../ui/controls");
mock.module("../../../ui/controls", () => ({
  ...controls,
  Button: () => null,
}));

const { PassPurchaseStatusScreen } = await import(
  "./pass-purchase-status-screen"
);
const { render, container } = clientRoot();

const orderId = "836223a1-29fd-4c4f-b876-49782ae18eda";
const total = { value: 299_000, exponent: 2, currency: "CZK" } as const;

test("a pass payment to retry shows its total beside the pay button", async () => {
  const { registry, workspace } = makeFakeCustomerData();
  workspace.passPurchaseStatus = {
    orderId,
    status: "cancelled",
    productKind: "unlimited",
    tier: "open-space",
    statusPath: "/status",
    retry: {
      priorPaymentAttemptId: "synthetic-attempt",
      price: {
        fingerprint: "a".repeat(64),
        subtotal: total,
        total,
        discounts: [],
      },
      disclosure: {
        documents: [
          {
            key: "terms-and-conditions",
            path: "/de-DE/agb",
            hash: "terms",
            hashAlgorithm: "sha256",
          },
          {
            key: "operating-rules",
            path: "/de-DE/hausordnung",
            hash: "rules",
            hashAlgorithm: "sha256",
          },
        ],
        earlyStartRequest: "Synthetic early start request",
      },
    },
  } satisfies CustomerPassPurchaseStatus;
  try {
    await render(
      <RegistryContext.Provider value={registry}>
        <AppLocaleProvider locale="de-DE">
          <PassPurchaseStatusScreen
            orderId={orderId}
            afterPayment={false}
            onClose={() => undefined}
          />
        </AppLocaleProvider>
      </RegistryContext.Provider>
    );
    await act(() =>
      Effect.runPromise(
        eventually(() =>
          workspace.calls.includes("getPassPurchaseStatus")
        ).pipe(Effect.andThen(quietly))
      )
    );
    expect(container().textContent).toContain(formatMoney(total, "de-DE"));
  } finally {
    await render(null);
    registry.dispose();
  }
});
