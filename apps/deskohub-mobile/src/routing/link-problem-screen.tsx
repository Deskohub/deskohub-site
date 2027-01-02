import { useRouter } from "expo-router";
import Link2Off from "lucide-react-native/icons/link-2-off";
import { StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useAppLocale } from "../i18n/locale-context";
import { m } from "../i18n/messages";
import { Card } from "../ui/card";
import { Button } from "../ui/controls";
import { EmptyState } from "../ui/empty-state";
import { FocusedStatusBar } from "../ui/focused-status-bar";
import { ScreenShown } from "../ui/screen-shown";
import { ScrollScreen } from "../ui/scroll-screen";
import { color, space } from "../ui/tokens";
import { openContactPage } from "./open-contact-page";

/**
 * Where a link lands that names no screen, such as one cut off in an email.
 * It never shows the link, which may hold a token. It sits outside the
 * signed-in guard.
 */
export function LinkProblemScreen() {
  const locale = useAppLocale();
  const router = useRouter();
  return (
    <SafeAreaView edges={["top"]} style={styles.page}>
      <FocusedStatusBar style="dark" />
      <ScreenShown />
      <ScrollScreen>
        <Card>
          <EmptyState
            icon={Link2Off}
            title={m.link_problem_title({}, { locale })}
            body={m.link_problem_body({}, { locale })}
          >
            <View style={styles.actions}>
              <Button
                label={m.link_problem_go_to_app({}, { locale })}
                onPress={() => router.replace("/")}
              />
              <Button
                variant="quiet"
                label={m.reservations_contact({}, { locale })}
                onPress={() => openContactPage()}
              />
            </View>
          </EmptyState>
        </Card>
      </ScrollScreen>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: color.paper },
  actions: { alignSelf: "stretch", gap: space.sm },
});
