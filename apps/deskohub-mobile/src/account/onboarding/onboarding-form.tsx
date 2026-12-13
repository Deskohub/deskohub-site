import { useHeaderHeight } from "expo-router/react-navigation";
import type {
  ComponentProps,
  JSXElementConstructor,
  ReactElement,
} from "react";
import { KeyboardAvoidingView, StyleSheet } from "react-native";
import { color } from "../../ui/tokens";
import { OnboardingFooter } from "./onboarding-footer";

// Narrow the native view at the render site so neither child can be omitted.
const StepFrame: JSXElementConstructor<
  Omit<ComponentProps<typeof KeyboardAvoidingView>, "children"> & {
    children: [fields: ReactElement, footer: ReactElement];
  }
> = KeyboardAvoidingView;

/** Each step supplies its own continue or submit action above the keyboard. */
export function OnboardingForm({
  children,
  ...action
}: ComponentProps<typeof OnboardingFooter> & {
  readonly children: ReactElement;
}) {
  const headerHeight = useHeaderHeight();
  return (
    <StepFrame
      behavior="padding"
      keyboardVerticalOffset={headerHeight}
      style={styles.screen}
    >
      {children}
      <OnboardingFooter {...action} />
    </StepFrame>
  );
}

const styles = StyleSheet.create({
  screen: { backgroundColor: color.paper, flex: 1 },
});
