import { Stack, useSegments } from "expo-router";
import { StyleSheet, View } from "react-native";
import { ReservationsRefreshRoot } from "../../src/account/reservations/reservations-refresh-root";
import { useAuthSession } from "../../src/auth/use-auth-session";
import { AccountConsentSyncRoot } from "../../src/consent/account-consent-sync-root";
import { CustomerDataProvider } from "../../src/customer-api/customer-data-provider";
import {
  NavigationRail,
  navigationRailWidth,
} from "../../src/navigation/navigation-rail";
import {
  StatusBarObserverContext,
  useStatusBarForeground,
} from "../../src/ui/focused-status-bar";
import { AvailableWidthContext, useViewport } from "../../src/ui/viewport";

/**
 * The signed-in app over the signed-in account's own data registry: the
 * `/` start-tab redirect, the Account, Book and Reservations tabs, and
 * booking a space (`book/`) and a reservation's access PIN
 * (`reservations/`) stacked above them so they stay out of the tab bar.
 * The Stack registers routes it doesn't declare, so `index`, `book/` and
 * `reservations/` need no screen here. The device's analytics consent follows the
 * account while the group is mounted, and the account's reservations are
 * read once per launch (`ReservationsRefreshRoot`).
 */
export default function AccountLayout() {
  const session = useAuthSession();
  const segments: readonly string[] = useSegments();
  const { availableWidth, isWide } = useViewport();
  const { foreground, observe } = useStatusBarForeground();
  const group = segments[1];
  const showRail =
    isWide &&
    group !== undefined &&
    group !== "index" &&
    group !== "onboarding";
  // The root guard mounts this group only while signed in.
  const accountId = session.status === "signed-in" ? session.user.id : "";
  const sessionStartedAt =
    session.status === "signed-in" ? session.signedInAt.getTime() : 0;
  return (
    <CustomerDataProvider
      accountId={accountId}
      sessionStartedAt={sessionStartedAt}
      sessionId={session.status === "signed-in" ? session.sessionId : undefined}
    >
      <AccountConsentSyncRoot accountId={accountId} />
      <ReservationsRefreshRoot />
      <View style={styles.shell}>
        {showRail && (
          <NavigationRail
            segments={segments}
            navyStatusBar={foreground === "light"}
          />
        )}
        <View style={styles.scenes}>
          <AvailableWidthContext
            value={availableWidth - (showRail ? navigationRailWidth : 0)}
          >
            <StatusBarObserverContext value={showRail ? observe : undefined}>
              <Stack screenOptions={{ headerShown: false }}>
                <Stack.Screen name="(tabs)" />
              </Stack>
            </StatusBarObserverContext>
          </AvailableWidthContext>
        </View>
      </View>
    </CustomerDataProvider>
  );
}

const styles = StyleSheet.create({
  shell: { flex: 1, flexDirection: "row" },
  scenes: { flex: 1, minWidth: 0 },
});
