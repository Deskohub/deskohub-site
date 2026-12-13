import { describe, expect, test } from "bun:test";
import Laptop from "lucide-react-native/icons/laptop";
import Smartphone from "lucide-react-native/icons/smartphone";
import {
  Children,
  type ComponentProps,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from "react";
import { AppLocaleProvider } from "../../i18n/locale-context";
import { Button } from "../../ui/controls";
import { ListRow } from "../../ui/list";
import { elementTree, flatStyle } from "../../ui/testing/element-tree";
import { PasskeyListRow } from "./passkey-list-row";

type RowElement = ReactElement<ComponentProps<typeof ListRow>>;
type ButtonElement = ReactElement<ComponentProps<typeof Button>>;

const row = (name = "Personal phone", disabled = false) => {
  const opened: Array<string> = [];
  const element = elementTree(
    PasskeyListRow,
    {
      name,
      details: "Synthetic provider",
      disabled,
      onRename: () => opened.push("rename"),
      onDelete: () => opened.push("delete"),
    },
    (child) => <AppLocaleProvider locale="en-US">{child}</AppLocaleProvider>
  ) as RowElement;
  return { element, opened };
};

const actions = (element: RowElement) => {
  const below = element.props.below as ReactElement<{ children?: ReactNode }>;
  return Children.toArray(below.props.children).filter(
    isValidElement
  ) as Array<ButtonElement>;
};

describe("PasskeyListRow", () => {
  test("uses a device icon from the passkey's name", () => {
    expect(row("Personal phone").element.props.icon).toBe(Smartphone);
    expect(row("Laptop").element.props.icon).toBe(Laptop);
  });

  test("keeps rename and remove actions beside the passkey details", () => {
    const { element, opened } = row();
    expect(element.type).toBe(ListRow);
    expect(element.props.onPress).toBeUndefined();
    const [rename, remove] = actions(element);
    expect(rename?.type).toBe(Button);
    expect(rename?.props.label).toBe("Rename");
    expect(rename?.props.accessibilityLabel).toBe("Rename Personal phone");
    expect(remove?.type).toBe(Button);
    expect(remove?.props.label).toBe("Remove");
    expect(remove?.props.accessibilityLabel).toBe("Delete Personal phone");
    rename?.props.onPress();
    remove?.props.onPress();
    expect(opened).toEqual(["rename", "delete"]);
  });

  test("wraps the inline icon actions in a narrow 280 px detail column", () => {
    const below = row().element.props.below as ReactElement<{
      readonly style?: unknown;
    }>;

    expect(flatStyle(below.props.style).flexWrap).toBe("wrap");
  });

  test("disables both actions while a passkey is being added", () => {
    const [rename, remove] = actions(row("Laptop", true).element);
    expect(rename?.props.disabled).toBe(true);
    expect(remove?.props.disabled).toBe(true);
  });
});
