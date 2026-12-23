import { type ComponentRef, useRef, useState } from "react";
import { Platform, type Pressable, type PressableProps } from "react-native";
import { choiceIndexForKey, tabStopIndex } from "./choice-group-keys";

export type ChoiceArrowKeys = "choose" | "focus";

type OptionElement = ComponentRef<typeof Pressable>;

/**
 * Makes the options of a `radiogroup` behave as one: spread the returned
 * `option(value)` on each option's Pressable. In a browser the group is one
 * tab stop, arrows, Home and End move the focus and the choice past disabled
 * options, and Space acts like a press. Where choosing has a large effect,
 * such as saving at once, `arrowKeys: "focus"` leaves the choice to Space
 * and Enter.
 *
 * Android gets none of the keyboard props. React Native sends it no key
 * events, and an option taken out of the tab order there also loses its
 * click action, so a hardware keyboard's Enter could not choose it.
 */
export function useChoiceGroup<Value extends string | number>({
  options,
  selected,
  onSelect,
  arrowKeys = "choose",
}: {
  readonly options: ReadonlyArray<{
    readonly value: Value;
    readonly disabled: boolean;
  }>;
  readonly selected: Value | undefined;
  /** Also hears a press or Space on the chosen option. */
  readonly onSelect: (value: Value) => void;
  /** Whether arrows, Home and End choose the option they reach. */
  readonly arrowKeys?: ChoiceArrowKeys | undefined;
}) {
  const elements = useRef(new Map<Value, OptionElement>());
  const enabled = options
    .filter(({ disabled }) => !disabled)
    .map(({ value }) => value);
  // The option the keys reached, while it holds the focus: Tab then leaves
  // the group even if another option is the chosen one.
  const [reached, setReached] = useState<Value>();
  const tabStop =
    enabled[tabStopIndex<Value | undefined>(enabled, reached ?? selected)];

  return (value: Value) => {
    const disabled = !enabled.includes(value);
    const radio = {
      role: "radio",
      "aria-checked": value === selected,
      "aria-disabled": disabled,
      disabled,
      onPress: () => onSelect(value),
    } as const satisfies PressableProps;
    if (Platform.OS !== "web") return radio;
    return {
      ...radio,
      ref: (element: OptionElement | null) => {
        if (element) elements.current.set(value, element);
        else elements.current.delete(value);
      },
      tabIndex: value === tabStop ? 0 : -1,
      onBlur: () => {
        // The browser window losing focus also blurs the option, which stays
        // the active element and gets the focus back with the window.
        if (Object.is(document.activeElement, elements.current.get(value))) {
          return;
        }
        setReached(undefined);
      },
      onKeyDown: (event) => {
        const { key, altKey, ctrlKey, metaKey, repeat } = event.nativeEvent;
        // A browser shortcut, such as Alt+Left to go back.
        if (altKey || ctrlKey || metaKey) return;
        const index = choiceIndexForKey(
          key,
          enabled.indexOf(value),
          enabled.length
        );
        if (index === undefined) return;
        // Arrows would scroll the page and Space would page down, also while
        // the group is disabled, as during a save, and still has the focus.
        event.preventDefault();
        const next = enabled[index];
        if (disabled || next === undefined) return;
        // Holding Space is one press, as holding Enter is.
        if (key === " " && repeat) return;
        elements.current.get(next)?.focus();
        setReached(next);
        if (key === " " || (arrowKeys === "choose" && next !== selected)) {
          onSelect(next);
        }
      },
    } as const satisfies PressableProps & {
      readonly ref: (element: OptionElement | null) => void;
    };
  };
}
