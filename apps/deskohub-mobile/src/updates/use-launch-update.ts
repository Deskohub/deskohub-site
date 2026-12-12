import { Effect, Fiber } from "effect";
import { FetchHttpClient } from "effect/http";
import * as Updates from "expo-updates";
import { useEffect, useState } from "react";
import { AppState, Platform } from "react-native";
import { androidVersion } from "./android-version";
import { checkCompatibility } from "./app-version";
import {
  type LaunchUpdatePhase,
  launchDownloadTimeoutMs,
  runLaunchUpdate,
  shouldCheckLaunchUpdate,
} from "./launch-update";
import type { ReadyUpdate } from "./ota-update";
import { launchUpdates } from "./reload-source";
import { configuredWorkspaceUpdateUrls } from "./workspace-update-urls";

export interface LaunchUpdateState {
  /** Includes a download that continued after the splash wait expired. */
  readonly settled: boolean;
  readonly phase: LaunchUpdatePhase;
  readonly lateReadyUpdate: ReadyUpdate | undefined;
}

/**
 * Runs the cold-start OTA update flow once per cold launch (`restartCount ===
 * 0`) in native release builds. Keeps `phase` at `"checking"` while the
 * manifest request is in flight, switches to `"updating"` while downloading
 * and reloading into a new update, and settles on `"done"` otherwise.
 */
export function useLaunchUpdate(
  downloadTimeoutMs = launchDownloadTimeoutMs
): LaunchUpdateState {
  const { restartCount } = Updates.useUpdates();
  const [checks] = useState(() =>
    shouldCheckLaunchUpdate({
      platform: Platform.OS,
      checkAutomatically: Updates.checkAutomatically,
      otaUpdatesEnabled: Updates.isEnabled && !__DEV__,
      restartCount,
    })
  );
  const [checkingConfig, setCheckingConfig] = useState(Boolean(androidVersion));
  useEffect(() => {
    if (!androidVersion) return;
    const check = checkCompatibility(
      configuredWorkspaceUpdateUrls.configUrl,
      androidVersion
    ).pipe(Effect.provide(FetchHttpClient.layer));
    const initial = Effect.runFork(
      check.pipe(Effect.ensuring(Effect.sync(() => setCheckingConfig(false))))
    );
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") Effect.runFork(check);
    });
    return () => {
      subscription.remove();
      Effect.runFork(Fiber.interrupt(initial));
    };
  }, []);
  const [phase, setPhase] = useState<LaunchUpdatePhase>(() =>
    checks ? "checking" : "done"
  );
  const [completed, setCompleted] = useState(!checks);
  const [lateReadyUpdate, setLateReadyUpdate] = useState<ReadyUpdate>();

  useEffect(() => {
    if (!checks) return;
    const fiber = Effect.runFork(
      runLaunchUpdate({
        updates: launchUpdates,
        downloadTimeoutMs,
        onPhase: setPhase,
        onLateReadyUpdate: setLateReadyUpdate,
      }).pipe(Effect.andThen(Effect.sync(() => setCompleted(true))))
    );
    return () => {
      Effect.runFork(Fiber.interrupt(fiber));
    };
  }, [checks, downloadTimeoutMs]);

  return {
    settled: completed && !checkingConfig && phase === "done",
    phase: checkingConfig && phase === "done" ? "checking" : phase,
    lateReadyUpdate,
  };
}
