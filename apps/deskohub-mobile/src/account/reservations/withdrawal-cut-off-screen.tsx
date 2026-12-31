import { Redirect, useNavigation, useRouter } from "expo-router";
import CircleAlert from "lucide-react-native/icons/circle-alert";
import { useContext, useEffect, useState } from "react";
import { ScrollView, StyleSheet } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppLocaleProvider, useAppLocale } from "../../i18n/locale-context";
import { m } from "../../i18n/messages";
import { useBackFallback } from "../../routing/back-fallback";
import { Button } from "../../ui/controls";
import { EmptyState } from "../../ui/empty-state";
import { FocusedStatusBar } from "../../ui/focused-status-bar";
import { ScreenShown } from "../../ui/screen-shown";
import { color, space } from "../../ui/tokens";
import { WithdrawalCutOffContext } from "./withdrawal-cut-off";
import { useWithdrawalEmail } from "./withdrawal-email";

const signInHref = "/sign-in";

/**
 * Shown when the session ended under a withdrawal: that it couldn't be
 * checked, and where to email it. It never says that nothing was submitted:
 * an earlier confirmation, left while unclear or still on its way, may have
 * arrived, even after a quote was read. It stays until the customer goes on to
 * sign in, in the language they were reading, and shows nothing of the account.
 */
export function WithdrawalCutOffScreen() {
  const { cutOff } = useContext(WithdrawalCutOffContext);
  // Opened by its address, with nothing to tell.
  if (cutOff === undefined) return <Redirect href="/" />;
  return (
    <AppLocaleProvider locale={cutOff.locale}>
      <CutOffNotice />
    </AppLocaleProvider>
  );
}

function CutOffNotice() {
  const locale = useAppLocale();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { markTold } = useContext(WithdrawalCutOffContext);
  const email = useWithdrawalEmail();
  useBackFallback(useNavigation(), signInHref);
  // Whichever way they leave, sign-in is next.
  useEffect(markTold, [markTold]);
  // The title's live region mounts empty and takes its text right after, as
  // screen readers often skip a region inserted together with its text.
  const [title, setTitle] = useState("");
  useEffect(
    () => setTitle(m.withdrawal_signed_out_title({}, { locale })),
    [locale]
  );
  return (
    <ScrollView
      style={styles.screen}
      contentContainerStyle={[
        styles.content,
        {
          paddingBottom: insets.bottom + space.lg,
          paddingTop: insets.top + space.lg,
        },
      ]}
    >
      <FocusedStatusBar style="dark" />
      <ScreenShown />
      <EmptyState
        icon={CircleAlert}
        title={title}
        body={m.withdrawal_signed_out_body({}, { locale })}
        email={email}
        live="assertive"
      >
        <Button
          label={m.signin_sign_in({}, { locale })}
          onPress={() => router.replace(signInHref)}
        />
      </EmptyState>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { backgroundColor: color.paper, flex: 1 },
  content: {
    alignSelf: "center",
    flexGrow: 1,
    justifyContent: "center",
    maxWidth: 480,
    paddingHorizontal: space.gutter,
    width: "100%",
  },
});
