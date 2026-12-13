import { describe, expect, mock, test } from "bun:test";
import { RegistryContext } from "@effect/atom-react";
import { Children } from "react";
import { AppLocaleProvider } from "../i18n/locale-context";
import { expoRouterStandIn } from "../testing/expo-router-stand-in";
import { AvailableWidthContext } from "../ui/viewport";

mock.module("expo-router", () => expoRouterStandIn());

const { makeFakeCustomerData } = await import(
  "../customer-api/testing/customer-data-test-registry"
);
const { FocusedStatusBar } = await import("../ui/focused-status-bar");
const { Masthead } = await import("../ui/masthead");
const { WorkspaceBrand } = await import("../ui/workspace-brand");
const { ScrollScreen } = await import("../ui/scroll-screen");
const { elementTree, find } = await import("../ui/testing/element-tree");
const { AccountIndexScreen } = await import("./account-index-screen");

describe("Account overview status bar", () => {
  const overview = (activeSection?: "profile") => {
    const { registry } = makeFakeCustomerData("linked");
    const menu =
      activeSection === undefined
        ? undefined
        : { activeSection, openSection: () => undefined };
    return find(
      elementTree(AccountIndexScreen, { menu }, (children) => (
        <RegistryContext value={registry}>
          <AppLocaleProvider locale="en-US">{children}</AppLocaleProvider>
        </RegistryContext>
      )),
      ScrollScreen
    )?.props;
  };

  test("a standalone Account overview owns its masthead and collapsed status bars", () => {
    const props = overview();
    expect(find(props?.masthead, Masthead)).toBeDefined();
    expect(find(props?.collapsedHeader, FocusedStatusBar)).toBeDefined();
  });

  test("the expanded list keeps the brand and sign-out without taking status bar ownership", () => {
    const props = overview("profile");
    expect(props?.masthead).toBeDefined();
    expect(find(props?.masthead, Masthead)).toBeUndefined();
    expect(find(props?.masthead, WorkspaceBrand)).toBeDefined();
    expect(find(props?.masthead, FocusedStatusBar)).toBeUndefined();
    expect(find(props?.collapsedHeader, FocusedStatusBar)).toBeUndefined();
  });
});

const { AccountProfileCard, AccountRootGroups } = await import(
  "./account-root-groups"
);
const { accountRootModel } = await import("./account-root-model");
const { sampleWorkspaceData } = await import(
  "../customer-api/testing/sample-fixtures"
);
const { hostTree, findAll, textOf, flatStyle } = await import(
  "../ui/testing/element-tree"
);
test.each([
  ["linked", "profile"],
  ["completion-required", "complete"],
  ["support-required", undefined],
  ["authenticated-unavailable", undefined],
  ["review-account", undefined],
  ["deletion-pending", undefined],
] as const)(
  "Account identity respects the profile destination for %s",
  (kind, destination) => {
    const model = accountRootModel(sampleWorkspaceData(kind).account);
    expect(model.profileDestination).toBe(destination);
    const tree = hostTree(
      <AccountProfileCard
        identity={model.identity}
        destination={model.profileDestination}
      />,
      (node) => <AppLocaleProvider locale="en-US">{node}</AppLocaleProvider>
    );
    const links = findAll(tree, "Pressable").filter(
      ({ props }) =>
        props.role === "link" && typeof props.onPress === "function"
    );
    expect(links).toHaveLength(destination ? 1 : 0);
    expect(
      findAll(tree, "Text").map(textOf).join("").replaceAll("\u200b", "")
    ).toContain(model.identity.email);
  }
);

test("wide Account stacks Access under Billing independently of Preferences", () => {
  const overview = (width: number) =>
    hostTree(
      <AccountRootGroups
        groups={[
          { heading: "billing", rows: [{ section: "billing" }] },
          { heading: "preferences", rows: [{ section: "language" }] },
          { heading: "access", rows: [{ section: "security" }] },
        ]}
      />,
      (node) => (
        <AvailableWidthContext value={width}>
          <AppLocaleProvider locale="cs-CZ">{node}</AppLocaleProvider>
        </AvailableWidthContext>
      )
    );
  const headings = (node: React.ReactNode) =>
    findAll(node, "Text")
      .filter(({ props }) => props.role === "heading")
      .map(textOf);
  const narrow = overview(360);
  const titles = headings(narrow);
  expect(titles).toHaveLength(3);
  const row = find(overview(800), "View");
  expect(flatStyle(row?.props.style).flexDirection).toBe("row");
  expect(Children.toArray(row?.props.children).map(headings)).toEqual([
    titles.filter((_, index) => index !== 1),
    titles.slice(1, 2),
  ]);
});
