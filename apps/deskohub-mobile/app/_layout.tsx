import { DefaultTheme, SplashScreen, Stack, ThemeProvider } from "expo-router";
import { useState } from "react";
import {
  useWithdrawalCutOffState,
  WithdrawalCutOffContext,
  withdrawalCutOffHref,
} from "../src/account/reservations/withdrawal-cut-off";
import { AnalyticsRoot } from "../src/analytics/analytics-root";
import { useAccountScreensOpen } from "../src/auth/account-screens-guard";
import { initializeBotProtection } from "../src/auth/bot-protection";
import { SignedInToast } from "../src/auth/signed-in-toast";
import { useAuthSession } from "../src/auth/use-auth-session";
import { CustomerDataExitCleanup } from "../src/customer-api/customer-data-exit";
import { readLaunchLocale } from "../src/i18n/launch-locale";
import { AppLocaleProvider } from "../src/i18n/locale-context";
import { useSessionLocale } from "../src/i18n/use-session-locale";
import { useBrandFontReady } from "../src/ui/brand-font";
import { ToastProvider } from "../src/ui/toast";
import { color } from "../src/ui/tokens";
import { LaunchHost } from "../src/updates/launch-host";
import { UpdateBanner } from "../src/updates/update-banner";
import { UpdateOfferProvider } from "../src/updates/update-offer-provider";
import { useLaunchUpdate } from "../src/updates/use-launch-update";

// The entry (index.ts) has already taken sign-in secrets out of the address
// bar; now load BotID for the sign-in requests (web production only).
initializeBotProtection();
// The splash stays up while a cold-start update check runs, the stored
// session is restored, and the brand face loads.
void SplashScreen.preventAutoHideAsync();

/**
 * Every navigator draws the brand paper while a screen mounts (such as the
 * start tab deciding where to open), not React Navigation's grey.
 */
const navigationTheme = {
  ...DefaultTheme,
  colors: { ...DefaultTheme.colors, background: color.paper },
};

export default function RootLayout() {
  const [launchLocale] = useState(readLaunchLocale);
  const launchUpdate = useLaunchUpdate();
  const session = useAuthSession();
  const { locale, choose } = useSessionLocale(session, launchLocale);
  const brandFontReady = useBrandFontReady();
  const restoring = session.status === "restoring";
  // The navigator mounts once the launch's session restore settles: while the
  // guard is still false a cold-start link to a signed-in route would be
  // replaced by the guard's redirect. Later session re-checks never unmount it.
  const [restored, setRestored] = useState(false);
  if (!restored && !restoring) setRestored(true);
  const accountScreensOpen = useAccountScreensOpen(session);
  const withdrawal = useWithdrawalCutOffState(session);
  if (!brandFontReady) return null;

  return (
    <AppLocaleProvider locale={locale} choose={choose}>
      <ToastProvider>
        <UpdateOfferProvider settled={launchUpdate.settled}>
          <LaunchHost restored={restored} phase={launchUpdate.phase}>
            <SignedInToast />
            <AnalyticsRoot>
              <CustomerDataExitCleanup>
                <ThemeProvider value={navigationTheme}>
                  <WithdrawalCutOffContext value={withdrawal}>
                    <Stack screenOptions={{ headerShown: false }}>
                      <Stack.Screen name="sign-in" />
                      {/* A closed guard opens sign-in, unless it cut off a
                    withdrawal: its page comes first. */}
                      <Stack.Protected
                        guard={accountScreensOpen}
                        redirectTo={
                          withdrawal.cutOff?.told === false
                            ? withdrawalCutOffHref
                            : undefined
                        }
                      >
                        <Stack.Screen name="(account)" />
                      </Stack.Protected>
                      {/* Navy under the "Signing you in…" screen, so no light
                    frame shows between it and the sign-in screen. */}
                      <Stack.Screen
                        name="auth/callback"
                        options={{
                          animation: "fade",
                          contentStyle: { backgroundColor: color.navy },
                        }}
                      />
                      <Stack.Screen name="account-deleted" />
                      <Stack.Screen name="withdrawal-by-email" />
                      <Stack.Screen name="dev/effect-smoke" />
                      <Stack.Screen name="dev/design-system" />
                      <Stack.Screen name="dev/booking-components" />
                      <Stack.Screen name="dev/reservations" />
                      <Stack.Screen name="dev/reveal-benchmark" />
                    </Stack>
                  </WithdrawalCutOffContext>
                </ThemeProvider>
              </CustomerDataExitCleanup>
            </AnalyticsRoot>
            {/* After the screens, so it lies over them; the toast lies over it. */}
            <UpdateBanner />
          </LaunchHost>
        </UpdateOfferProvider>
      </ToastProvider>
    </AppLocaleProvider>
  );
}
