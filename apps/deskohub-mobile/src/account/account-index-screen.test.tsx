import { describe, expect, mock, test } from "bun:test";
import { RegistryContext } from "@effect/atom-react";
import { Children } from "react";
import { AppLocaleProvider } from "../i18n/locale-context";
import { expoRouterStandIn } from "../testing/expo-router-stand-in";
import { AvailableWidthContext } from "../ui/viewport";

mock.module("expo-router", () => expoRouterStandIn());

const { makeFakeCustomerData, settle } = await import(
  "../customer-api/testing/customer-data-test-registry"
);
const { accountAtom } = await import("../customer-api/customer-data-runtime");
const { AsyncView } = await import("../customer-api/async-view");
const { m } = await import("../i18n/messages");
const { heldPassesAtom, passCatalogAtom, unlimitedAutoRenewalsAtom } =
  await import("../passes/pass-reads");
const { FocusedStatusBar } = await import("../ui/focused-status-bar");
const { Masthead } = await import("../ui/masthead");
const { SignOutButton } = await import("./sign-out-button");
const { WorkspaceBrand } = await import("../ui/workspace-brand");
const { ScrollScreen } = await import("../ui/scroll-screen");
const { elementTree, find } = await import("../ui/testing/element-tree");
const { AccountIndexScreen } = await import("./account-index-screen");

test("refreshing the Account tab reads the pass catalogue, the held passes and the renewals again", async () => {
  const { registry, workspace } = makeFakeCustomerData("linked");
  workspace.fail("listPassOffers", "rate-limited");
  const heldPasses = heldPassesAtom("en-US");
  const renewals = unlimitedAutoRenewalsAtom("en-US");
  const unmounts = [
    registry.mount(passCatalogAtom),
    registry.mount(heldPasses),
    registry.mount(renewals),
  ];
  const settleAll = async () => {
    await settle(registry, passCatalogAtom);
    await settle(registry, heldPasses);
    await settle(registry, renewals);
  };
  const reads = () => ({
    catalog: workspace.calls.filter((call) => call === "listPassOffers").length,
    held: workspace.calls.filter((call) => call === "listPasses").length,
    renewals: workspace.calls.filter(
      (call) => call === "getUnlimitedAutoRenewals"
    ).length,
  });
  try {
    await settle(registry, accountAtom);
    await settleAll();
    expect(reads()).toEqual({ catalog: 1, held: 1, renewals: 1 });
    const screen = elementTree(AccountIndexScreen, {}, (children) => (
      <RegistryContext value={registry}>
        <AppLocaleProvider locale="en-US">{children}</AppLocaleProvider>
      </RegistryContext>
    ));
    find(screen, ScrollScreen)?.props.onRefresh?.();
    await settleAll();
    expect(reads()).toEqual({ catalog: 2, held: 2, renewals: 2 });
  } finally {
    for (const unmount of unmounts) unmount();
    registry.dispose();
  }
});

test("an account that can't be read keeps the rows that need none", async () => {
  const { registry, workspace } = makeFakeCustomerData("linked");
  workspace.fail("getAccount", "rate-limited");
  await settle(registry, accountAtom);
  const within = (children: React.ReactElement) => (
    <RegistryContext value={registry}>
      <AppLocaleProvider locale="en-US">{children}</AppLocaleProvider>
    </RegistryContext>
  );
  const view = find(elementTree(AccountIndexScreen, {}, within), AsyncView);
  const labels = findAll(hostTree(view, within), "Text").map(textOf);

  for (const label of [
    m.account_retry,
    m.account_section_language,
    m.account_section_legal,
    m.account_contact_us,
  ])
    expect(labels).toContain(label({}, { locale: "en-US" }));
  registry.dispose();
});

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

  test("a standalone Account overview uses the branded masthead with sign-out", () => {
    const props = overview();
    expect(find(props?.masthead, Masthead)).toBeDefined();
    expect(
      find(find(props?.masthead, Masthead)?.props.actions, SignOutButton)
    ).toBeDefined();
  });

  test("the expanded list keeps the brand and sign-out without taking status bar ownership", () => {
    const props = overview("profile");
    expect(props?.masthead).toBeDefined();
    expect(find(props?.masthead, Masthead)).toBeUndefined();
    expect(find(props?.masthead, WorkspaceBrand)).toBeDefined();
    expect(find(props?.masthead, SignOutButton)).toBeDefined();
    expect(find(props?.masthead, FocusedStatusBar)).toBeUndefined();
  });
});

const { AccountProfileCard, AccountRootGroups, AccountRootSkeleton } =
  await import("./account-root-groups");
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

const accountTree = (node: React.ReactNode, width: number) =>
  hostTree(node, (child) => (
    <AvailableWidthContext value={width}>
      <AppLocaleProvider locale="cs-CZ">{child}</AppLocaleProvider>
    </AvailableWidthContext>
  ));

const wideColumns = (node: React.ReactNode) => {
  const row = findAll(accountTree(node, 800), "View").find(
    ({ props }) => flatStyle(props.style).flexDirection === "row"
  );
  return Children.toArray(row?.props.children);
};

test.each([true, false])(
  "Access follows Billing with referrals enabled = %j",
  (referralsEnabled) => {
    const account = sampleWorkspaceData("linked").account;
    if (account.kind !== "linked") throw new Error("expected linked fixture");
    const { groups } = accountRootModel({ ...account, referralsEnabled });
    const overview = <AccountRootGroups groups={groups} />;
    const headings = (node: React.ReactNode) =>
      findAll(node, "Text")
        .filter(({ props }) => props.role === "heading")
        .map(textOf);
    const titles = headings(accountTree(overview, 360));
    expect(titles).toHaveLength(referralsEnabled ? 4 : 3);
    expect(wideColumns(overview).map(headings)).toEqual([
      [...titles.slice(0, 1), ...titles.slice(-1)],
      titles.slice(1, -1),
    ]);
  }
);

test("wide skeleton stacks the two Access rows below Billing and Membership below Preferences", () => {
  const rowCounts = wideColumns(<AccountRootSkeleton />).map((column) =>
    Children.toArray(find(column, "View")?.props.children).map((card) =>
      Children.count(findAll(card, "View")[1]?.props.children)
    )
  );
  expect(rowCounts).toEqual([
    [3, 2],
    [3, 1],
  ]);
});
