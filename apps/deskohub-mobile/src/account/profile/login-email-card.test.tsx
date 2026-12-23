import { describe, expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { AppLocaleProvider } from "../../i18n/locale-context";
import { TestWindowDimensions } from "../../testing/window-dimensions";
import { Badge } from "../../ui/badge";
import { elementTree, findAll, flatStyle } from "../../ui/testing/element-tree";
import { LoginEmailCard } from "./login-email-card";

/** Whether the badge shares the address's line at a text size. */
const badgeBesideAddress = (fontScale: number, compact: boolean) => {
  const tree = elementTree(
    LoginEmailCard,
    { email: testEmailAddress("ada"), compact },
    (node) => (
      <TestWindowDimensions
        value={{ width: 360, height: 780, scale: 3, fontScale }}
      >
        <AppLocaleProvider locale="en-US">{node}</AppLocaleProvider>
      </TestWindowDimensions>
    )
  );
  expect(findAll(tree, Badge)).toHaveLength(1);
  return findAll(tree, "View").some(
    (view) =>
      flatStyle(view.props.style).flexDirection === "row" &&
      findAll(view, Badge).length > 0 &&
      findAll(view, "View").length === 1
  );
};

describe("LoginEmailCard", () => {
  test.each([true, false])(
    "at Android's 130%% text the badge leaves the address's line (compact: %p)",
    (compact) => {
      expect(badgeBesideAddress(1, compact)).toBe(true);
      expect(badgeBesideAddress(1.29999995, compact)).toBe(false);
      expect(badgeBesideAddress(1.3, compact)).toBe(false);
    }
  );
});
