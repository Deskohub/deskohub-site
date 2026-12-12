import { expect, mock, test } from "bun:test";
import { RegistryContext } from "@effect/atom-react";
import {
  Children,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from "react";
import { accountAtom } from "../customer-api/customer-data-runtime";
import {
  makeFakeCustomerData,
  settle,
} from "../customer-api/testing/customer-data-test-registry";
import { expoRouterStandIn } from "../testing/expo-router-stand-in";
import { elementTree, find, hostTree } from "../ui/testing/element-tree";

let paymentMethodsReleased = false;
const openWorkspacePage = mock(async (_path: string, _locale: string) => ({
  type: "opened",
}));

mock.module("expo-router", () => ({
  ...expoRouterStandIn(),
  Redirect: "redirect",
}));
mock.module("./account-release", () => ({
  useAccountRelease: () => ({ paymentMethods: paymentMethodsReleased }),
}));
mock.module("../routing/open-workspace-page", () => ({ openWorkspacePage }));
mock.module("../ui/toast", () => ({
  useToast: () => ({ show: () => undefined }),
}));

const { PaymentMethodsHandoffScreen } = await import(
  "./payment-methods-handoff"
);
const { AppLocaleProvider: LocaleProvider } = await import(
  "../i18n/locale-context"
);

const firstAction = (
  node: ReactNode
): ReactElement<{ onPress?: () => void; children?: ReactNode }> | undefined => {
  if (!isValidElement<{ onPress?: () => void; children?: ReactNode }>(node))
    return undefined;
  if (typeof node.props.onPress === "function") return node;
  return Children.toArray(node.props.children)
    .map(firstAction)
    .find((element) => element !== undefined);
};

test("redirects to Account while saved payment methods are withheld", () => {
  paymentMethodsReleased = false;
  const tree = elementTree(PaymentMethodsHandoffScreen, {});

  expect(find(tree, "redirect")?.props.href).toBe("/account");
  expect(firstAction(tree)).toBeUndefined();
});

test("a linked customer can open the gated saved-card manager on the website", async () => {
  paymentMethodsReleased = true;
  openWorkspacePage.mockClear();
  const { registry } = makeFakeCustomerData("linked");
  try {
    await settle(registry, accountAtom);
    const within = (children: ReactElement) => (
      <RegistryContext.Provider value={registry}>
        <LocaleProvider locale="cs-CZ">{children}</LocaleProvider>
      </RegistryContext.Provider>
    );
    const tree = hostTree(
      elementTree(PaymentMethodsHandoffScreen, {}, within),
      within
    );
    const button = firstAction(tree);

    expect(button).toBeDefined();
    await button?.props.onPress?.();
    expect(openWorkspacePage).toHaveBeenCalledWith("/account/billing", "cs-CZ");
  } finally {
    registry.dispose();
  }
});
