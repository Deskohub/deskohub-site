import { StyleSheet, View } from "react-native";
import { useAppLocale } from "../i18n/locale-context";
import { m } from "../i18n/messages";
import { Button } from "../ui/controls";
import { Notice, type NoticeTone } from "../ui/notice";
import { space } from "../ui/tokens";
import { AppSignInLayout } from "./app-sign-in-layout";
import { GoogleSignInButton } from "./google/google-sign-in-button";

/**
 * The sign-in page the app opened to sign in with Google. It leaves for
 * Google at once, and hands the session back once Google returns. When
 * Google didn't sign the customer in, it says why and offers Google again,
 * or email instead.
 */
export function AppSignInGoogleStep({
  phase,
  notice,
  onRetry,
  onUseEmail,
}: {
  /** `leaving` for Google, `returning` to the app, or `waiting` on the customer. */
  readonly phase: "leaving" | "returning" | "waiting";
  /** Why Google didn't sign the customer in: a cancel is calm, not an error. */
  readonly notice?: { readonly tone: NoticeTone; readonly message: string };
  onRetry(): void;
  onUseEmail(): void;
}) {
  const locale = useAppLocale();
  const busy = phase !== "waiting";
  return (
    <AppSignInLayout
      title={m.signin_google_title({}, { locale })}
      action={
        <GoogleSignInButton
          onPress={onRetry}
          busy={busy}
          busyLabel={
            phase === "returning"
              ? m.signin_returning_to_app({}, { locale })
              : undefined
          }
          disabled={false}
        />
      }
    >
      <View style={styles.block}>
        <Notice tone={notice?.tone ?? "info"} message={notice?.message} />
        {notice !== undefined && (
          <Button
            variant="quiet"
            label={m.signin_continue_with_email({}, { locale })}
            onPress={onUseEmail}
            disabled={busy}
          />
        )}
      </View>
    </AppSignInLayout>
  );
}

const styles = StyleSheet.create({
  block: { gap: space.md },
});
