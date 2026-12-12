import { expect, mock, test } from "bun:test";
import { RegistryContext } from "@effect/atom-react";
import {
  Children,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from "react";
import {
  makeFakeCustomerData,
  settle,
} from "../../customer-api/testing/customer-data-test-registry";
import { AppLocaleProvider } from "../../i18n/locale-context";
import { expoRouterStandIn } from "../../testing/expo-router-stand-in";
import { elementTree, hostTree } from "../../ui/testing/element-tree";

const openWorkspacePage = mock(async (_path: string, _locale: string) => ({
  type: "opened",
}));
mock.module("expo-router", () => expoRouterStandIn());
mock.module("../../routing/open-workspace-page", () => ({ openWorkspacePage }));
mock.module("../../ui/toast", () => ({
  useToast: () => ({ show: () => undefined }),
}));

const { accountAtom } = await import(
  "../../customer-api/customer-data-runtime"
);
const { invoiceListAtom } = await import("./invoices-state");
const { InvoicesScreen } = await import("./invoices-screen");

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

const treeFor = async (empty: boolean) => {
  const { registry, workspace } = makeFakeCustomerData("linked");
  if (empty) workspace.data = { ...workspace.data, invoices: [] };
  await settle(registry, accountAtom);
  await settle(registry, invoiceListAtom("en-US"));
  const within = (children: ReactElement) => (
    <RegistryContext.Provider value={registry}>
      <AppLocaleProvider locale="en-US">{children}</AppLocaleProvider>
    </RegistryContext.Provider>
  );
  return {
    registry,
    tree: hostTree(elementTree(InvoicesScreen, {}, within), within),
  };
};

test("invoice export opens the localized website billing page for a populated list", async () => {
  openWorkspacePage.mockClear();
  const { registry, tree } = await treeFor(false);
  try {
    const exportButton = firstAction(tree);

    expect(exportButton).toBeDefined();
    await exportButton?.props.onPress?.();
    expect(openWorkspacePage).toHaveBeenCalledWith("/account/billing", "en-US");
  } finally {
    registry.dispose();
  }
});

test("invoice export is not offered when there are no invoices", async () => {
  openWorkspacePage.mockClear();
  const { registry, tree } = await treeFor(true);
  try {
    expect(firstAction(tree)).toBeUndefined();
    expect(openWorkspacePage).not.toHaveBeenCalled();
  } finally {
    registry.dispose();
  }
});
