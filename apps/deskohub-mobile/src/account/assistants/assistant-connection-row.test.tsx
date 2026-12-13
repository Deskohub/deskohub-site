import { describe, expect, test } from "bun:test";
import ShieldCheck from "lucide-react-native/icons/shield-check";
import {
  Children,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from "react";
import { StyleSheet } from "react-native";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/controls";
import { AssistantConnectionRow } from "./assistant-connection-row";
import type { AssistantRow } from "./connected-assistants";

type Props = {
  readonly children?: ReactNode;
  readonly below?: ReactNode;
  readonly description?: string;
  readonly role?: string;
  readonly "aria-label"?: string;
  readonly accessibilityLabel?: string;
  readonly label?: string;
};

/** Every element in a returned element tree that matches. */
const findAll = (
  node: ReactNode,
  matches: (element: ReactElement<Props>) => boolean
): ReadonlyArray<ReactElement<Props>> => {
  if (!isValidElement<Props>(node)) return [];
  return [
    ...(matches(node) ? [node] : []),
    ...[node.props.children, node.props.below]
      .flatMap((slot) => Children.toArray(slot))
      .flatMap((child) => findAll(child, matches)),
  ];
};

const row = (overrides: Partial<AssistantRow> = {}): AssistantRow => ({
  id: "consent-a",
  name: "Synthetic Assistant",
  details: { kind: "date", date: "4 Mar 2026" },
  scopes: ["offerings:read", "reservations:read"],
  administration: false,
  ...overrides,
});

const render = (shown: AssistantRow, inlineActions = false) =>
  AssistantConnectionRow({
    row: shown,
    locale: "en-US",
    inlineActions,
    onDisconnect: () => undefined,
  });

describe("AssistantConnectionRow", () => {
  test("its Disconnect button is named after the assistant, not only its visible label", () => {
    const [disconnect] = findAll(
      render(row()),
      (element) => element.type === Button
    );
    expect(disconnect?.props.accessibilityLabel).toBeString();
    expect(disconnect?.props.accessibilityLabel).not.toBe(
      disconnect?.props.label
    );
    expect(disconnect?.props.accessibilityLabel).toContain(
      "Synthetic Assistant"
    );
  });

  test("lists granted scopes and puts administrator access in a shield badge", () => {
    const items = (shown: AssistantRow) =>
      findAll(render(shown), (element) => element.props.role === "listitem");

    expect(items(row())).toHaveLength(2);
    expect(items(row({ administration: true }))).toHaveLength(2);
    const admin = render(row({ administration: true }));
    expect(admin.props.badge.type).toBe(Badge);
    expect(admin.props.badge.props.tone).toBe("danger");
    expect(admin.props.badge.props.icon).toBe(ShieldCheck);
  });

  test("the scope list is a labelled list", () => {
    const [list] = findAll(
      render(row()),
      (element) => element.props.role === "list"
    );
    expect(list?.props["aria-label"]).toBeString();
  });

  test("an assistant without scopes or administrator access has no list", () => {
    expect(
      findAll(
        render(row({ scopes: [] })),
        (element) => element.props.role === "list"
      )
    ).toEqual([]);
  });

  test("only the permissions and the disconnect action share a row", () => {
    const compact = render(row());
    const wide = render(row(), true);
    expect(wide.props.description).toBe(compact.props.description);
    expect(
      StyleSheet.flatten(wide.props.below.props.style)?.flexDirection
    ).toBe("row");
    expect(
      StyleSheet.flatten(compact.props.below.props.style)?.flexDirection
    ).toBeUndefined();
    for (const layout of [compact, wide]) {
      expect(
        findAll(layout.props.below, (item) => item.type === Button)
      ).toHaveLength(1);
      expect(
        findAll(layout.props.below, (item) => item.props.role === "list")
      ).toHaveLength(1);
    }
  });
});
