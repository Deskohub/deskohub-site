import { afterAll, describe, expect, mock, spyOn, test } from "bun:test";
import { RegistryContext } from "@effect/atom-react";
import type { ReactElement, ReactNode } from "react";
import { AppLocaleProvider } from "../../i18n/locale-context";
import { expoRouterStandIn } from "../../testing/expo-router-stand-in";
import {
  elementTree,
  findAll,
  hostTree,
  textOf,
} from "../../ui/testing/element-tree";

mock.module("expo-router", () => expoRouterStandIn());

const { ToastProvider } = await import("../../ui/toast");
const { accountAtom } = await import(
  "../../customer-api/customer-data-runtime"
);
const { savedCardsAtom } = await import("../../customer-api/saved-cards");
const { makeFakeCustomerData, settle } = await import(
  "../../customer-api/testing/customer-data-test-registry"
);
const { PaymentMethodsScreen } = await import("./payment-methods-screen");
const { m } = await import("../../i18n/messages");

const makeScreen = async (
  savedCards: {
    readonly enabled: boolean;
    readonly cards: ReadonlyArray<{
      readonly contractId: string;
      readonly circuit?: string;
      readonly suffix?: string;
    }>;
  },
  kind: "linked" | "completion-required" = "linked"
) => {
  const { registry, workspace } = makeFakeCustomerData(kind);
  workspace.savedCards = savedCards;
  const unmountAccount = registry.mount(accountAtom);
  const unmountCards =
    kind === "linked" ? registry.mount(savedCardsAtom) : undefined;
  await settle(registry, accountAtom);
  if (kind === "linked") await settle(registry, savedCardsAtom);
  const within = (node: ReactElement) => (
    <RegistryContext.Provider value={registry}>
      <AppLocaleProvider locale="en-US">
        <ToastProvider>{node}</ToastProvider>
      </AppLocaleProvider>
    </RegistryContext.Provider>
  );
  const { error } = console;
  const warnings = spyOn(console, "error").mockImplementation((...args) => {
    if (!/incorrect casing|does not recognize the/.test(String(args[0])))
      error(...args);
  });
  let tree: ReactNode = null;
  try {
    const component = elementTree(PaymentMethodsScreen, {}, within);
    tree = hostTree(component, within);
  } finally {
    warnings.mockRestore();
  }
  return {
    registry,
    workspace,
    tree,
    dispose: () => {
      unmountAccount();
      unmountCards?.();
      registry.dispose();
    },
  };
};

describe("PaymentMethodsScreen", () => {
  test("lists a masked card and a removal control without exposing its contract reference", async () => {
    const { dispose, tree } = await makeScreen({
      enabled: true,
      cards: [
        {
          contractId: "dh123456789abc",
          circuit: "VISA",
          suffix: "1234",
        },
      ],
    });
    try {
      const text = findAll(tree, "Text").map(textOf).join(" ");
      expect(text).toContain(m.payment_methods_remove({}, { locale: "en-US" }));
      expect(text).not.toContain("dh123456789abc");
      expect(text).toContain("VISA");
      expect(text).toContain("1234");
    } finally {
      dispose();
    }
  });

  test("offers card enrollment when the enabled account has no cards", async () => {
    const { dispose, tree } = await makeScreen({
      enabled: true,
      cards: [],
    });
    try {
      const text = findAll(tree, "Text").map(textOf).join(" ");
      expect(text).toContain(m.payment_methods_empty({}, { locale: "en-US" }));
      expect(text).toContain(m.payment_methods_add({}, { locale: "en-US" }));
    } finally {
      dispose();
    }
  });

  test("does not request card data or render controls for an unlinked account", async () => {
    const { dispose, tree, workspace } = await makeScreen(
      { enabled: true, cards: [] },
      "completion-required"
    );
    try {
      const text = findAll(tree, "Text").map(textOf).join(" ");
      expect(text).not.toContain(
        m.payment_methods_add({}, { locale: "en-US" })
      );
      expect(workspace.calls).not.toContain("getSavedCards");
    } finally {
      dispose();
    }
  });

  test("does not render saved-card controls while the server gate is off", async () => {
    const { dispose, tree } = await makeScreen({
      enabled: false,
      cards: [],
    });
    try {
      const text = findAll(tree, "Text").map(textOf).join(" ");
      expect(text).not.toContain(
        m.payment_methods_add({}, { locale: "en-US" })
      );
      expect(text).not.toContain(
        m.payment_methods_empty({}, { locale: "en-US" })
      );
    } finally {
      dispose();
    }
  });
});

afterAll(() => {
  mock.module("expo-router", () => expoRouterStandIn());
});
