import { useHeaderHeight } from "expo-router/react-navigation";
import {
  type ComponentRef,
  type ReactNode,
  useCallback,
  useRef,
  useState,
} from "react";
import { KeyboardAvoidingView, ScrollView, StyleSheet } from "react-native";
import type { AppLocale } from "../../i18n/app-locale";
import {
  FocusedFieldContext,
  useFocusedFieldScroll,
} from "../../ui/focused-field-scroll";
import { ScreenShown } from "../../ui/screen-shown";
import { ScrollScreenContext } from "../../ui/scroll-screen";
import { color, space } from "../../ui/tokens";
import { useContentColumn, useViewport } from "../../ui/viewport";
import { QuietUpdateOffer } from "../../updates/update-offer-card";
import { type BookingStep, BookingSteps } from "./booking-steps";

/**
 * A booking step under the stack's app bar: the step progress (raised once
 * the body scrolls), the scrolling body on the screen gutter, and the
 * booking bar pinned at the bottom. Content can scroll the body back to
 * its top as in a `ScrollScreen` (`useScrollScreenToTop`), as a restart
 * notice does.
 */
export function BookingStepLayout({
  step,
  locale,
  bar,
  children,
}: {
  readonly step: BookingStep;
  readonly locale: AppLocale;
  /** The `BookingBar`, always shown, so the price never scrolls away. */
  readonly bar: ReactNode;
  readonly children: ReactNode;
}) {
  const column = useContentColumn("wide");
  const { isWide } = useViewport();
  const headerHeight = useHeaderHeight();
  const [raised, setRaised] = useState(false);
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const focusedField = useFocusedFieldScroll(scroll);
  const scrollToTop = useCallback(
    () => scroll.current?.scrollTo({ y: 0, animated: false }),
    []
  );
  return (
    <KeyboardAvoidingView
      behavior="padding"
      keyboardVerticalOffset={headerHeight}
      style={styles.screen}
    >
      <ScreenShown />
      <BookingSteps
        current={step}
        raised={raised}
        locale={locale}
        contentWidth="wide"
      />
      <ScrollView
        ref={scroll}
        onLayout={focusedField.onLayout}
        style={styles.body}
        contentContainerStyle={[
          styles.content,
          column,
          isWide && styles.wideContent,
        ]}
        keyboardShouldPersistTaps="handled"
        scrollEventThrottle={32}
        onScroll={({ nativeEvent }) =>
          setRaised(nativeEvent.contentOffset.y > 0)
        }
      >
        <QuietUpdateOffer backdrop="paper" style={styles.updateOffer} />
        <FocusedFieldContext value={focusedField.tracker}>
          <ScrollScreenContext value={scrollToTop}>
            {children}
          </ScrollScreenContext>
        </FocusedFieldContext>
      </ScrollView>
      {bar}
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  screen: { backgroundColor: color.paper, flex: 1 },
  body: { flex: 1 },
  content: {
    gap: 0,
    paddingBottom: space.xxl,
    paddingHorizontal: space.gutter,
    paddingTop: space.md,
  },
  updateOffer: { marginBottom: space.lg },
  wideContent: { flexGrow: 1 },
});
