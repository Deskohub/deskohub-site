import { describe, expect, mock, test } from "bun:test";
import { asWebApp } from "../../../testing/web-platform";
import {
  elementTree,
  findAll,
  type HostProps,
  hostTree,
} from "../../../ui/testing/element-tree";
import { attachRadios, pressKey } from "../../../ui/testing/radio-keys";
import { ChooseCards } from "./choose-cards";

const cards = (disabled = false) => {
  const onSelect = mock((_value: number) => undefined);
  const tree = hostTree(
    elementTree(ChooseCards<number>, {
      label: "group",
      options: [
        { value: 5, label: "5", content: null },
        { value: 10, label: "10", content: null, disabled: true },
        { value: 20, label: "20", content: null },
      ],
      selected: 5,
      disabled,
      onSelect,
    })
  );
  return {
    radios: findAll(tree, "Pressable").map(({ props }) => props),
    onSelect,
  };
};

const press = (radio: HostProps | undefined) => {
  const onPress = radio?.onPress;
  if (typeof onPress !== "function") throw new Error("Nothing to press");
  onPress();
};

describe("ChooseCards", () => {
  test("a press chooses another card and leaves the chosen one alone", () => {
    const { radios, onSelect } = cards();
    press(radios[0]);
    expect(onSelect).not.toHaveBeenCalled();
    press(radios[2]);
    expect(onSelect.mock.calls).toEqual([[20]]);
  });

  test("in the installed app every card keeps the system's own focus and click", () => {
    for (const radio of cards().radios) {
      expect(radio.tabIndex).toBeUndefined();
      expect(radio.focusable).toBeUndefined();
    }
  });

  describe("in a browser", () => {
    asWebApp();

    test("is one tab stop where arrows choose past an unavailable card", () => {
      const { radios, onSelect } = cards();
      expect(radios.map((radio) => radio.tabIndex)).toEqual([0, -1, -1]);
      const instances = attachRadios(radios);
      pressKey(radios[0], " ");
      expect(onSelect).not.toHaveBeenCalled();
      pressKey(radios[0], "ArrowDown");
      expect(instances[2]?.focus).toHaveBeenCalled();
      expect(onSelect.mock.calls).toEqual([[20]]);
    });

    test("Alt+Left stays the browser's shortcut", () => {
      const { radios, onSelect } = cards();
      const event = pressKey(radios[0], "ArrowLeft", { altKey: true });
      expect(event.preventDefault).not.toHaveBeenCalled();
      expect(onSelect).not.toHaveBeenCalled();
    });

    test("a disabled group ignores keys and keeps them from scrolling the page", () => {
      const { radios, onSelect } = cards(true);
      for (const key of ["ArrowDown", "Home", "End", " "]) {
        expect(pressKey(radios[0], key).preventDefault).toHaveBeenCalled();
      }
      expect(onSelect).not.toHaveBeenCalled();
    });
  });
});
