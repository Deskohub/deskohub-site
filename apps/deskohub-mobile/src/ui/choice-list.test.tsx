import { describe, expect, mock, test } from "bun:test";
import { StyleSheet } from "react-native";
import { asWebApp } from "../testing/web-platform";
import { ChoiceList } from "./choice-list";
import {
  elementTree,
  find,
  findAll,
  type HostProps,
  hostTree,
} from "./testing/element-tree";
import { attachRadios, pressKey } from "./testing/radio-keys";
import { color } from "./tokens";

type Value = "a" | "b" | "c";

const list = (disabled?: boolean, arrowKeys?: "choose" | "focus") => {
  const onSelect = mock((_value: Value) => undefined);
  const tree = hostTree(
    elementTree(ChoiceList<Value>, {
      label: "group",
      choices: [
        { value: "a", label: "A", description: "about a" },
        { value: "b", label: "B" },
        { value: "c", label: "C", disabled: true },
      ],
      selected: "a",
      onSelect,
      disabled,
      arrowKeys,
    })
  );
  return {
    tree,
    group: find(tree, "View")?.props,
    radios: findAll(tree, "Pressable").map((radio) => radio.props),
    onSelect,
  };
};

const resting = (radio: HostProps | undefined) =>
  (StyleSheet.flatten(
    (radio?.style as (state: { pressed: boolean }) => unknown)?.({
      pressed: false,
    }) as never
  ) ?? {}) as Record<string, unknown>;

describe("ChoiceList", () => {
  test("is a named radio group of radio cards with their states", () => {
    const { group, radios } = list();
    expect(group?.role).toBe("radiogroup");
    expect(group?.["aria-label"]).toBe("group");
    expect(radios.map((radio) => radio.role)).toEqual([
      "radio",
      "radio",
      "radio",
    ]);
    expect(radios.map((radio) => radio["aria-checked"])).toEqual([
      true,
      false,
      false,
    ]);
    expect(radios.map((radio) => radio["aria-disabled"])).toEqual([
      false,
      false,
      true,
    ]);
  });

  test("the selected card is outlined orange on the action tint", () => {
    const { radios } = list();
    expect(resting(radios[0])).toMatchObject({
      borderColor: color.action,
      borderWidth: 2,
      backgroundColor: color.actionTint,
      borderRadius: 14,
      minHeight: 56,
    });
    expect(resting(radios[1])).toMatchObject({
      borderColor: color.line,
      borderWidth: 1,
      backgroundColor: color.surface,
    });
    expect(resting(radios[2]).backgroundColor).toBe(color.disabledField);
  });

  test("a description adds a second line", () => {
    const { tree } = list();
    const cards = findAll(tree, "Pressable");
    expect(findAll(cards[0], "Text")).toHaveLength(2);
    expect(findAll(cards[1], "Text")).toHaveLength(1);
  });

  test("pressing a card selects its value", () => {
    const { radios, onSelect } = list();
    (radios[1]?.onPress as (() => void) | undefined)?.();
    expect(onSelect).toHaveBeenCalledWith("b");
  });

  describe("in a browser", () => {
    asWebApp();

    test("with a keyboard the group is one tab stop and arrows skip a disabled card", () => {
      const { radios, onSelect } = list();
      expect(radios.map((radio) => radio.tabIndex)).toEqual([0, -1, -1]);
      const instances = attachRadios(radios);
      expect(
        pressKey(radios[1], "ArrowDown").preventDefault
      ).toHaveBeenCalled();
      expect(instances[0]?.focus).toHaveBeenCalled();
      // The first card is already the chosen one, so nothing changes.
      expect(onSelect).not.toHaveBeenCalled();
      pressKey(radios[0], "ArrowDown");
      expect(instances[1]?.focus).toHaveBeenCalled();
      expect(onSelect.mock.calls).toEqual([["b"]]);
      expect(instances[2]?.focus).not.toHaveBeenCalled();
    });

    test("Space acts like a press, on the chosen card too", () => {
      const { radios, onSelect } = list();
      attachRadios(radios);
      expect(pressKey(radios[0], " ").preventDefault).toHaveBeenCalled();
      expect(pressKey(radios[1], " ").preventDefault).toHaveBeenCalled();
      expect(onSelect.mock.calls).toEqual([["a"], ["b"]]);
    });

    test("a held Space chooses once and never scrolls the page", () => {
      const { radios, onSelect } = list();
      attachRadios(radios);
      pressKey(radios[1], " ");
      for (let held = 0; held < 3; held++) {
        const event = pressKey(radios[1], " ", { repeat: true });
        expect(event.preventDefault).toHaveBeenCalled();
      }
      expect(onSelect.mock.calls).toEqual([["b"]]);
    });

    test("other keys are left to the browser", () => {
      const { radios, onSelect } = list();
      attachRadios(radios);
      expect(pressKey(radios[0], "Tab").preventDefault).not.toHaveBeenCalled();
      expect(onSelect).not.toHaveBeenCalled();
    });

    test.each(["altKey", "ctrlKey", "metaKey"] as const)(
      "a key pressed with %s stays the browser's shortcut",
      (modifier) => {
        const { radios, onSelect } = list();
        const instances = attachRadios(radios);
        for (const key of ["ArrowLeft", "ArrowRight", "Home", "End", " "]) {
          const event = pressKey(radios[0], key, { [modifier]: true });
          expect(event.preventDefault).not.toHaveBeenCalled();
        }
        expect(instances[1]?.focus).not.toHaveBeenCalled();
        expect(onSelect).not.toHaveBeenCalled();
      }
    );

    test("arrows, Home and End only move the focus when asked to; Space chooses", () => {
      const { radios, onSelect } = list(false, "focus");
      const instances = attachRadios(radios);
      for (const key of ["ArrowDown", "End"]) {
        expect(pressKey(radios[0], key).preventDefault).toHaveBeenCalled();
      }
      expect(instances[1]?.focus).toHaveBeenCalledTimes(2);
      pressKey(radios[1], "Home");
      expect(instances[0]?.focus).toHaveBeenCalledTimes(1);
      expect(onSelect).not.toHaveBeenCalled();
      pressKey(radios[1], " ");
      expect(onSelect.mock.calls).toEqual([["b"]]);
    });

    test("a disabled group keeps its keys from scrolling the page", () => {
      const { radios } = list(true);
      for (const key of ["ArrowDown", "ArrowUp", "Home", "End", " "]) {
        expect(pressKey(radios[0], key).preventDefault).toHaveBeenCalled();
      }
      expect(pressKey(radios[0], "Tab").preventDefault).not.toHaveBeenCalled();
    });

    test("a disabled group ignores keys and holds no tab stop", () => {
      const { radios, onSelect } = list(true);
      const instances = attachRadios(radios);
      expect(radios.map((radio) => radio.tabIndex)).toEqual([-1, -1, -1]);
      pressKey(radios[0], "ArrowDown");
      pressKey(radios[1], " ");
      expect(instances[1]?.focus).not.toHaveBeenCalled();
      expect(onSelect).not.toHaveBeenCalled();
    });
  });

  test("in the installed app every card keeps the system's own focus and TalkBack's press", () => {
    for (const radio of list().radios) {
      expect(radio.tabIndex).toBeUndefined();
      expect(radio.focusable).toBeUndefined();
      expect(radio.onKeyDown).toBeUndefined();
    }
  });

  test("a disabled group disables every card", () => {
    expect(list(true).radios.every((radio) => radio.disabled === true)).toBe(
      true
    );
  });
});
