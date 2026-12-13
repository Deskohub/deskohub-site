import { expect, mock, test } from "bun:test";
import { RegistryContext } from "@effect/atom-react";
import { act } from "react";
import { AppLocaleProvider } from "../i18n/locale-context";
import { clientRoot } from "../testing/client-root";
import { expoRouterStandIn } from "../testing/expo-router-stand-in";
import { type SavedCardEnrollmentOutcome, savedCardsAtom } from "./saved-cards";
import {
  makeFakeCustomerData,
  settle,
} from "./testing/customer-data-test-registry";

const clearReturn = mock(() => undefined);
mock.module("expo-router", () => ({
  ...expoRouterStandIn({
    useLocalSearchParams: () => ({ enrollment: "dhcard123456789abc" }),
  }),
  router: { setParams: clearReturn },
}));
const { useSavedCardActions } = await import("./use-saved-card-actions");
const root = clientRoot({ keepFetch: true });

test("a cold return with a lost reply preserves the uncertain result and consumes the order only once", async () => {
  const { workspace, registry } = makeFakeCustomerData();
  workspace.savedCards = { enabled: true, cards: [] };
  workspace.fail("verifySavedCardEnrollment", "transport-failure");
  const stop = registry.mount(savedCardsAtom);
  const outcome = Promise.withResolvers<SavedCardEnrollmentOutcome>();
  function Return() {
    useSavedCardActions(outcome.resolve);
    return null;
  }
  try {
    await settle(registry, savedCardsAtom);
    await root.render(
      <RegistryContext.Provider value={registry}>
        <AppLocaleProvider locale="en-US">
          <Return />
        </AppLocaleProvider>
      </RegistryContext.Provider>
    );
    await act(async () => {
      expect(await outcome.promise).toBe("unconfirmed");
    });
    expect(clearReturn).toHaveBeenCalledTimes(1);
    expect(await settle(registry, savedCardsAtom)).toMatchObject({
      success: { cards: [{ suffix: "1234" }] },
    });
    expect(workspace.calls).toEqual([
      "getSavedCards",
      "verifySavedCardEnrollment",
      "getSavedCards",
    ]);
  } finally {
    await root.render(null);
    stop();
    registry.dispose();
  }
});
