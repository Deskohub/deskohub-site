import { type ComponentRef, useRef } from "react";
import { Platform, type Pressable, type PressableProps } from "react-native";
import { choiceIndexForKey, tabStopIndex } from "./choice-group-keys";

type OptionElement = ComponentRef<typeof Pressable>;

/**
 * Makes the options of a `radiogroup` behave as one: spread the returned
 * `option(value)` on each option's Pressable. In a browser the group is one
 * tab stop, arrows, Home and End move the focus and the choice past disabled
 * options, and Space acts like a press.
 *
 * Android gets none of the keyboard props. React Native sends it no key
 * events, and an option taken out of the tab order there also stops being
 * clickable for TalkBack; the system's own focus reaches every option.
 */
export function useChoiceGroup<Value extends string>({
  options,
  selected,
  onSelect,
}: {
  readonly options: ReadonlyArray<{
    readonly value: Value;
    readonly disabled: boolean;
  }>;
  readonly selected: Value | undefined;
  /** Also hears a press or Space on the chosen option. */
  readonly onSelect: (value: Value) => void;
}) {
  const elements = useRef(new Map<Value, OptionElement>());
  const enabled = options
    .filter(({ disabled }) => !disabled)
    .map(({ value }) => value);
  const tabStop = enabled[tabStopIndex<Value | undefined>(enabled, selected)];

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
      onKeyDown: (event) => {
        if (disabled) return;
        const { key } = event.nativeEvent;
        const index = choiceIndexForKey(
          key,
          enabled.indexOf(value),
          enabled.length
        );
        const next = index === undefined ? undefined : enabled[index];
        if (next === undefined) return;
        // Arrows would scroll the page and Space would page down.
        event.preventDefault();
        elements.current.get(next)?.focus();
        if (key === " " || next !== selected) onSelect(next);
      },
    } as const satisfies PressableProps & {
      readonly ref: (element: OptionElement | null) => void;
    };
  };
}
