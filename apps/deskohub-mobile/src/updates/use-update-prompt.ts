import { Effect, Fiber } from "effect";
import { FetchHttpClient, type HttpClient } from "effect/http";
import { nativeBuildVersion } from "expo-application";
import * as Updates from "expo-updates";
import { useEffect, useState, useSyncExternalStore } from "react";
import { AppState, Platform } from "react-native";
import { installingPackageName } from "../../modules/install-source";
import { trackUpdateApplied } from "../analytics/events";
import { useAnalyticsConsent } from "../consent/use-analytics-consent";
import { deviceCapabilitiesLayer } from "../customer-api/device-capabilities-layer";
import { readApkUpdater } from "./apk-updater";
import { requirements } from "./app-version";
import { recordAppliedUpdate } from "./applied-update";
import type { LaunchUpdatePhase } from "./launch-update";
import { prepareOptionalApk } from "./native-install";
import { type NativeUpdateOffer, nextNativeUpdate } from "./native-release";
import type { ReadyUpdate } from "./ota-update";
import { launchUpdates } from "./reload-source";
import {
  planUpdateCheck,
  runUpdateCheck,
  scheduleUpdateChecks,
} from "./update-check";
import {
  dismissUpdatePrompt,
  noUpdatePromptDismissals,
  selectUpdatePrompt,
  updatePromptWaitsForConsent,
} from "./update-prompt";
import { useUpdateActions } from "./use-update-actions";
import { configuredWorkspaceUpdateUrls } from "./workspace-update-urls";

// The app's one runtime edge for update work: every Effect here runs in the
// background, and none reports a failure to the visitor.
const runInBackground = (
  effect: Effect.Effect<unknown, unknown, HttpClient.HttpClient>
): void => {
  Effect.runFork(
    effect.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Update prompt work failed", cause)
      ),
      Effect.provide(FetchHttpClient.layer)
    )
  );
};

/**
 * Records an update this launch applied, checks for a newer APK on launch,
 * and checks for a JS update, a rollback and a newer APK when the app
 * returns to the foreground (`scheduleUpdateChecks`). Returns the one prompt
 * to show, none while the analytics consent prompt waits for an answer. Accepting restarts into
 * the downloaded or embedded update, or downloads the offered APK;
 * dismissing hides that offer for the rest of the session.
 */
export function useUpdatePrompt(
  initialReadyUpdate?: ReadyUpdate,
  phase: LaunchUpdatePhase = "done"
) {
  const requirement = useSyncExternalStore(
    requirements.subscribe,
    requirements.get,
    () => undefined
  );
  const [updater] = useState(readApkUpdater);
  const [prepared, setPrepared] = useState<NativeUpdateOffer>();
  const [readyUpdate, setReadyUpdate] = useState<ReadyUpdate>();
  const [nativeUpdate, setNativeUpdate] = useState<NativeUpdateOffer>();
  const [dismissals, setDismissals] = useState(noUpdatePromptDismissals);

  useEffect(() => {
    // Debug and dev-client builds load JS from Metro: expo-updates is
    // disabled there or rejects every check, so they skip the JS update.
    const plan = planUpdateCheck({
      platform: Platform.OS,
      otaUpdatesEnabled: Updates.isEnabled && !__DEV__,
      installingPackageName: installingPackageName(),
    });
    if (!(plan.otaUpdate || plan.nativeRelease)) {
      return;
    }
    if (plan.otaUpdate) {
      runInBackground(
        recordAppliedUpdate(Updates, trackUpdateApplied).pipe(
          Effect.provide(deviceCapabilitiesLayer)
        )
      );
    }
    return scheduleUpdateChecks({
      plan,
      appState: AppState,
      now: Date.now,
      check: (checks) =>
        runInBackground(
          runUpdateCheck({
            plan: {
              ...checks,
              otaUpdate: checks.otaUpdate && !requirements.get(),
            },
            updates: launchUpdates,
            installedBuildVersion: nativeBuildVersion,
            latestReleaseUrl: configuredWorkspaceUpdateUrls.latestReleaseUrl,
            // A downloaded update or rollback stays ready until the restart,
            // so a later empty or failed check keeps it, and a newer one
            // replaces it: the next start launches only the newest.
            onReadyUpdate: (update) => {
              if (update !== undefined) {
                setReadyUpdate(update);
              }
            },
            onNativeRelease: (check) =>
              setNativeUpdate((previous) => nextNativeUpdate(previous, check)),
          })
        ),
    });
  }, []);

  useEffect(() => {
    if (!nativeUpdate || requirement || phase !== "done") return;
    const fiber = Effect.runFork(
      prepareOptionalApk(updater, nativeUpdate).pipe(
        Effect.tap((offer) => Effect.sync(() => setPrepared(offer))),
        Effect.ignore
      )
    );
    return () => {
      Effect.runFork(Fiber.interrupt(fiber));
    };
  }, [nativeUpdate, requirement, updater, phase]);
  const consent = useAnalyticsConsent();
  const prompt = updatePromptWaitsForConsent(consent.status)
    ? undefined
    : selectUpdatePrompt({
        nativeUpdate: prepared === nativeUpdate ? prepared : undefined,
        readyUpdate: readyUpdate ?? initialReadyUpdate,
        runsEmbeddedUpdate: Updates.isEmbeddedLaunch,
        dismissals,
      });

  const actions = useUpdateActions({
    requirement,
    prompt,
    ready: readyUpdate ?? initialReadyUpdate,
    settled: phase === "done",
    release: nativeUpdate,
    updater,
  });
  return {
    prompt: actions.prompt,
    requirement: requirement?.reason,
    activity: actions.activity,
    accept: actions.accept,
    fallback: actions.fallback,
    dismiss: () => {
      const shown = actions.prompt;
      if (shown) {
        actions.clear();
        setDismissals((current) => dismissUpdatePrompt(current, shown));
      }
    },
  };
}
