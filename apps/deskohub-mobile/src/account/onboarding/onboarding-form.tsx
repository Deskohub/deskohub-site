import { useHeaderHeight } from "expo-router/react-navigation";
import type { ComponentProps, ReactElement } from "react";
import { KeyboardAvoidingView, StyleSheet } from "react-native";
import { color } from "../../ui/tokens";
import { OnboardingFooter } from "./onboarding-footer";

/** Each step supplies its own continue or submit action above the keyboard. */
export function OnboardingForm({
  children,
  ...action
}: ComponentProps<typeof OnboardingFooter> & {
  readonly children: ReactElement;
}) {
  const headerHeight = useHeaderHeight();
  return (
    <KeyboardAvoidingView
      behavior="padding"
      keyboardVerticalOffset={headerHeight}
      style={styles.screen}
    >
      {children}
      <OnboardingFooter {...action} />
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  screen: { backgroundColor: color.paper, flex: 1 },
});
