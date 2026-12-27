import { expect, mock, test } from "bun:test";
import type { CustomerHeldEntryPack } from "@deskohub/workspace-customer-api";
import { RegistryContext } from "@effect/atom-react";
import { Effect } from "effect";
import { AsyncResult } from "effect/reactivity";
import { act, createContext, useContext, useEffect } from "react";
import {
  makeFakeCustomerData,
  settle,
} from "../../../customer-api/testing/customer-data-test-registry";
import { AppLocaleProvider } from "../../../i18n/locale-context";
import { clientRoot } from "../../../testing/client-root";
import { eventually, quietly } from "../../../testing/eventually";
import { expoRouterStandIn } from "../../../testing/expo-router-stand-in";

const RouteFocus = createContext(true);
mock.module("expo-router", () =>
  expoRouterStandIn({
    useIsFocused: () => useContext(RouteFocus),
    useFocusEffect: (effect: () => undefined | (() => void)) => {
      const focused = useContext(RouteFocus);
      useEffect(() => (focused ? effect() : undefined), [effect, focused]);
    },
  })
);
mock.module("../../../auth/auth-client", () => ({
  apiOrigin: "https://workspace.deskohub.example",
}));

// Only what happens on leaving is under test, not what the screen draws.
mock.module("../../../ui/scroll-screen", () => ({ ScrollScreen: () => null }));

const { heldPassesAtom } = await import("../../pass-reads");
const { PassPurchaseStatusScreen } = await import(
  "./pass-purchase-status-screen"
);
const { render } = clientRoot();

const orderId = "836223a1-29fd-4c4f-b876-49782ae18eda";
const boughtPack: CustomerHeldEntryPack = {
  kind: "entry-pack",
  tier: "open-space",
  status: "active",
  size: 5,
  passId: orderId,
  validFrom: "2026-12-01",
  lastUsableDate: "2027-01-31",
  bookedDates: [],
  entriesLeft: 5,
};

test.each(["closed", "covered"] as const)(
  "the held passes include the bought pack once the pending status screen is %s",
  async (leaving) => {
    const { registry, workspace } = makeFakeCustomerData();
    workspace.passList = { held: [], boughtForOthers: [] };
    workspace.passPurchaseStatus = {
      orderId,
      status: "pending",
      productKind: "entry-pack",
      tier: "open-space",
      statusPath: "/status",
    };
    const heldPasses = heldPassesAtom("en-US");
    // The passes screen stays mounted under the status screen.
    const unmountList = registry.mount(heldPasses);
    const heldIds = () => {
      const passes = registry.get(heldPasses);
      return AsyncResult.isSuccess(passes)
        ? passes.value.held.map(({ passId }) => passId)
        : undefined;
    };
    const showStatus = (focused: boolean) =>
      render(
        <RegistryContext.Provider value={registry}>
          <AppLocaleProvider locale="en-US">
            <RouteFocus.Provider value={focused}>
              <PassPurchaseStatusScreen
                orderId={orderId}
                afterPayment
                onClose={() => undefined}
              />
            </RouteFocus.Provider>
          </AppLocaleProvider>
        </RegistryContext.Provider>
      );
    try {
      await settle(registry, heldPasses);
      await showStatus(true);
      await act(() =>
        Effect.runPromise(
          eventually(() =>
            workspace.calls.includes("getPassPurchaseStatus")
          ).pipe(Effect.andThen(quietly))
        )
      );

      // The payment settles on the server before the screen reads it again.
      workspace.passList = { held: [boughtPack], boughtForOthers: [] };
      expect(heldIds()).toEqual([]);
      if (leaving === "closed") await render(null);
      else await showStatus(false);
      await act(() => Effect.runPromise(quietly));
      expect(heldIds()).toEqual([orderId]);
    } finally {
      await render(null);
      unmountList();
      registry.dispose();
    }
  }
);
