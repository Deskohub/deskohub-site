import { expect, test } from "bun:test";
import type { ReactElement } from "react";
import { View } from "react-native";
import { AppLocaleProvider } from "../i18n/locale-context";
import { TestWindowDimensions } from "../testing/window-dimensions";
import { Skeleton, SkeletonGroup } from "../ui/skeleton";
import {
  elementTree,
  findAll,
  flatStyle,
  hostTree,
} from "../ui/testing/element-tree";
import { space } from "../ui/tokens";
import {
  AccountRowsSkeleton,
  BillingEditorSkeleton,
  DeletionContentSkeleton,
  OnboardingSkeleton,
  PasskeysSkeleton,
  PaymentMethodsSkeleton,
  ProfileEditorSkeleton,
} from "./account-loading-skeleton";

const within = (node: ReactElement) => (
  <TestWindowDimensions
    value={{ width: 360, height: 800, scale: 1, fontScale: 1 }}
  >
    <AppLocaleProvider locale="en-US">{node}</AppLocaleProvider>
  </TestWindowDimensions>
);

const loadingShapes = [
  ["account rows", AccountRowsSkeleton, { label: "Loading", rows: 2 }],
  ["passkeys", PasskeysSkeleton, { label: "Loading" }],
  ["payment methods", PaymentMethodsSkeleton, { label: "Loading" }],
  ["profile", ProfileEditorSkeleton, { label: "Loading" }],
  ["billing", BillingEditorSkeleton, { label: "Loading" }],
  ["account deletion", DeletionContentSkeleton, { label: "Loading" }],
  ["onboarding", OnboardingSkeleton, { label: "Loading" }],
] as const;

for (const [name, Component, props] of loadingShapes) {
  test(`${name} initial load uses shaped skeleton content`, () => {
    const tree = elementTree(Component, props as never, within);
    expect(tree).toBeDefined();
    expect((tree as ReactElement).type).toBe(SkeletonGroup);
  });
}

test("passkey actions keep inline icons and wrap at 280 px", () => {
  const narrow = (node: ReactElement) => (
    <TestWindowDimensions
      value={{ width: 280, height: 800, scale: 1, fontScale: 1 }}
    >
      <AppLocaleProvider locale="en-US">{node}</AppLocaleProvider>
    </TestWindowDimensions>
  );
  const tree = hostTree(<PasskeysSkeleton label="Loading" />, narrow);
  const actionRow = findAll(tree, View).find(
    (view) => flatStyle(view.props.style).flexWrap === "wrap"
  );

  expect(actionRow).toBeDefined();
  const actionButtons = findAll(actionRow, View).filter(
    (view) => flatStyle(view.props.style).minHeight === 40
  );
  expect(actionButtons).toHaveLength(2);
  for (const action of actionButtons) {
    expect(flatStyle(action.props.style).flexDirection).toBe("row");
  }
});

test("profile loading centers the avatar and reserves the full form shape", () => {
  const tree = hostTree(<ProfileEditorSkeleton label="Loading" />, within);
  const rawTree = elementTree(
    ProfileEditorSkeleton,
    { label: "Loading" },
    within
  );
  const views = findAll(tree, View);
  const avatarSection = views.find((view) => {
    const style = flatStyle(view.props.style);
    return style.paddingTop !== undefined && style.gap !== undefined;
  });

  expect(avatarSection).toBeDefined();
  expect(flatStyle(avatarSection?.props.style).alignItems).toBe("center");
  expect(flatStyle(avatarSection?.props.style).flexDirection).toBeUndefined();
  expect(
    findAll(rawTree, Skeleton).filter((block) => block.props.height === 52)
  ).toHaveLength(3);
});

test("wide profile loading keeps the paired name fields and half phone field", () => {
  const tree = hostTree(<ProfileEditorSkeleton label="Loading" />, (node) => (
    <TestWindowDimensions
      value={{ width: 1024, height: 900, scale: 1, fontScale: 1 }}
    >
      <AppLocaleProvider locale="en-US">{node}</AppLocaleProvider>
    </TestWindowDimensions>
  ));
  const pairedFields = findAll(tree, View).find((view) => {
    const style = flatStyle(view.props.style);
    return (
      style.flexDirection === "row" &&
      style.alignItems === "flex-start" &&
      style.gap === space.md
    );
  });
  const halfPhoneField = findAll(tree, View).find((view) => {
    const style = flatStyle(view.props.style);
    return style.width === "50%" && style.paddingRight !== undefined;
  });

  expect(pairedFields).toBeDefined();
  expect(halfPhoneField).toBeDefined();
});
