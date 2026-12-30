import { ScrollView, StyleSheet } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAppLocale } from "../i18n/locale-context";
import { m } from "../i18n/messages";
import { ErrorState } from "../ui/async-states";
import { ScreenShown } from "../ui/screen-shown";
import { color, space } from "../ui/tokens";
import { authClient } from "./auth-client";

/**
 * Stands in for the signed-in screens while the browser's first session read
 * hasn't succeeded: the customer may well be signed in, so it offers the
 * read again instead of the sign-in page, and shows nothing of an account.
 * Better Auth also reads again when the tab regains focus or the connection
 * returns. The address stays, so the page being opened follows.
 */
export function SessionUnconfirmedScreen() {
  const locale = useAppLocale();
  const insets = useSafeAreaInsets();
  const { isPending, refetch } = authClient.useSession();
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
      <ScreenShown />
      <ErrorState
        message={m.account_error_unavailable({}, { locale })}
        retryLabel={m.account_retry({}, { locale })}
        onRetry={() => void refetch()}
        retrying={isPending}
      />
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
    paddingHorizontal: space.xl,
    width: "100%",
  },
});
