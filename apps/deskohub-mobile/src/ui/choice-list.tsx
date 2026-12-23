import { Pressable, View } from "react-native";
import type { AppLocale } from "../i18n/app-locale";
import {
  RadioCardContent,
  radioCardStyle,
  radioGroupStyle,
} from "./radio-card";
import { type ChoiceArrowKeys, useChoiceGroup } from "./use-choice-group";

export interface Choice<Value extends string> {
  readonly value: Value;
  readonly label: string;
  /** The language the label is in when it isn't the app's, such as a language's own name. */
  readonly labelLocale?: AppLocale;
  /** A second line, such as a price or why the choice is unavailable. */
  readonly description?: string;
  /** A quieter third line under the description. */
  readonly detail?: string;
  readonly disabled?: boolean;
}

/**
 * A single-choice group: one radio card per choice, the selected one
 * outlined in orange on the action tint. The whole card is the target.
 */
export function ChoiceList<Value extends string>({
  label,
  choices,
  selected,
  onSelect,
  disabled = false,
  arrowKeys,
}: {
  /** Names the group for assistive technology. */
  readonly label: string;
  readonly choices: ReadonlyArray<Choice<Value>>;
  readonly selected: Value | undefined;
  readonly onSelect: (value: Value) => void;
  readonly disabled?: boolean;
  /** `focus` leaves the choice to Space and Enter, for one that saves at once. */
  readonly arrowKeys?: ChoiceArrowKeys | undefined;
}) {
  const option = useChoiceGroup({
    options: choices.map((choice) => ({
      value: choice.value,
      disabled: disabled || choice.disabled === true,
    })),
    selected,
    onSelect,
    arrowKeys,
  });
  return (
    <View role="radiogroup" aria-label={label} style={radioGroupStyle}>
      {choices.map((choice) => {
        const isSelected = choice.value === selected;
        const isDisabled = disabled || choice.disabled === true;
        return (
          <Pressable
            key={choice.value}
            {...option(choice.value)}
            style={({ pressed }) =>
              radioCardStyle({
                checked: isSelected,
                disabled: isDisabled,
                pressed,
              })
            }
          >
            <RadioCardContent
              label={choice.label}
              labelLocale={choice.labelLocale}
              description={choice.description}
              detail={choice.detail}
              checked={isSelected}
              disabled={isDisabled}
            />
          </Pressable>
        );
      })}
    </View>
  );
}
