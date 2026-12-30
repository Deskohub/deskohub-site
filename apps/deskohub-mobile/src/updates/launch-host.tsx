import * as SplashScreen from "expo-splash-screen";
import {
  type ReactNode,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";
import { Platform, StyleSheet, View } from "react-native";
import { ScreenCovered } from "../ui/screen-shown";
import {
  type LaunchStage,
  landed,
  launchFeedbackDelayMs,
  launchStage,
  mountRoutes,
  revealed,
} from "./launch-flow";
import { launchRestart } from "./launch-restart";
import type { LaunchUpdatePhase } from "./launch-update";
import { LaunchUpdateScreen } from "./launch-update-screen";
import { useUpdateOfferState } from "./update-offer";

// Android posts this option to its main queue. Set it before mounting so
// the stationary logo cannot fade over the first 400 ms of the moving die.
SplashScreen.setOptions({ duration: 0, fade: false });

export function LaunchHost({
  phase,
  restored,
  children,
}: {
  readonly phase: LaunchUpdatePhase;
  readonly restored: boolean;
  readonly children: ReactNode;
}) {
  const offer = useUpdateOfferState();
  const [previous, setStage] = useState<LaunchStage>("pending");
  const [prolonged, setProlonged] = useState(false);
  const stage = launchStage(previous, {
    prolonged,
    restored,
    phase,
    web: Platform.OS === "web",
    requirement: offer.requirement,
    activity: offer.activity?.kind ?? "idle",
  });
  if (stage !== previous) setStage(stage);
  const restart = useSyncExternalStore(
    launchRestart.subscribe,
    launchRestart.get,
    () => undefined
  );
  const restarting = restart !== undefined && stage === "loading";
  // A reload can reject after the die has landed. Reuse that landing for
  // the error or reveal, even if React batches both changes into one render.
  const [atRest, setAtRest] = useState(false);
  if (atRest && !restarting) {
    setAtRest(false);
    if (landed(stage) !== stage) setStage(landed(stage));
  }
  const quiet = stage === "pending" && Platform.OS !== "web";
  useEffect(() => {
    if (!quiet) return;
    const timer = setTimeout(() => setProlonged(true), launchFeedbackDelayMs);
    return () => clearTimeout(timer);
  }, [quiet]);
  const covered = stage !== "done";
  const readyToHideSplash = stage !== "pending";
  useEffect(() => {
    if (readyToHideSplash) SplashScreen.hide();
  }, [readyToHideSplash]);
  // Android drops the OTA reload screen at RUN_JS_BUNDLE_END, before
  // compatibility checks and session restoration finish. Paint its match
  // underneath, even while a cold start still has the native splash.
  if (stage === "pending" && Platform.OS === "web") return null;
  return (
    <View style={styles.root}>
      {mountRoutes(stage) && (
        <View
          style={styles.root}
          pointerEvents={covered ? "none" : "auto"}
          accessibilityElementsHidden={covered}
          importantForAccessibility={covered ? "no-hide-descendants" : "auto"}
        >
          <ScreenCovered value={covered}>{children}</ScreenCovered>
        </View>
      )}
      {stage !== "done" && (
        <LaunchUpdateScreen
          stage={restarting ? "settling" : stage}
          offer={offer}
          onSettled={
            restarting
              ? () => {
                  setAtRest(true);
                  restart();
                }
              : () => setStage(landed)
          }
          onRevealed={() => setStage(revealed)}
        />
      )}
    </View>
  );
}
const styles = StyleSheet.create({ root: { flex: 1 } });
