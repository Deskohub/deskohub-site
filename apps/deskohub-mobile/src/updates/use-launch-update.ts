import { Effect, Fiber } from "effect";
import * as Updates from "expo-updates";
import { useEffect, useState } from "react";
import { Platform } from "react-native";
import {
  type LaunchUpdatePhase,
  runLaunchUpdate,
  shouldCheckLaunchUpdate,
} from "./launch-update";
import type { ReadyUpdate } from "./ota-update";

export interface LaunchUpdateState {
  readonly phase: LaunchUpdatePhase;
  readonly lateReadyUpdate: ReadyUpdate | undefined;
}

/**
 * Runs the cold-start OTA update flow once per cold launch (`restartCount ===
 * 0`) in native release builds. Keeps `phase` at `"checking"` while the
 * manifest request is in flight, switches to `"updating"` while downloading
 * and reloading into a new update, and settles on `"done"` otherwise.
 */
export function useLaunchUpdate(): LaunchUpdateState {
  const { restartCount } = Updates.useUpdates();
  const [checks] = useState(() =>
    shouldCheckLaunchUpdate({
      platform: Platform.OS,
      checkAutomatically: Updates.checkAutomatically,
      otaUpdatesEnabled: Updates.isEnabled && !__DEV__,
      restartCount,
    })
  );
  const [phase, setPhase] = useState<LaunchUpdatePhase>(() =>
    checks ? "checking" : "done"
  );
  const [lateReadyUpdate, setLateReadyUpdate] = useState<ReadyUpdate>();

  useEffect(() => {
    if (!checks) return;
    const fiber = Effect.runFork(
      runLaunchUpdate({
        updates: Updates,
        onPhase: setPhase,
        onLateReadyUpdate: setLateReadyUpdate,
      })
    );
    return () => {
      Effect.runFork(Fiber.interrupt(fiber));
    };
  }, [checks]);

  return { phase, lateReadyUpdate };
}
