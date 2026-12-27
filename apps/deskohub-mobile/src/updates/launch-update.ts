import { Effect, Fiber, Option } from "effect";
import {
  type OtaUpdateReloadSource,
  type OtaUpdateSource,
  type ReadyUpdate,
  readyUpdateFromFetch,
  reloadIntoUpdate,
} from "./ota-update";

/**
 * Cold-start OTA update phases:
 * - `checking`: querying the manifest while the native splash screen stays up.
 * - `updating`: downloading an available update or applying a rollback with
 *   the animated logo and "Updating…" screen visible, then reloading into it.
 * - `done`: launch update work is settled and the app can show its screens.
 */
export type LaunchUpdatePhase = "checking" | "updating" | "done";

/** The part of `expo-updates` the cold-start update check uses. */
export interface LaunchUpdateSource
  extends OtaUpdateSource,
    OtaUpdateReloadSource {
  readonly isEmbeddedLaunch: boolean;
}

/**
 * How long a cold start waits for the manifest check before opening the
 * cached bundle (for example, on a stalled connection).
 */
export const launchCheckTimeoutMs = 5000;

/**
 * How long a cold start waits for a confirmed update to finish downloading
 * before opening the cached bundle and letting the download finish in the
 * background.
 */
export const launchDownloadTimeoutMs = 15_000;

/**
 * Whether this mount should run the cold-start OTA update check. Web is
 * served fresh by the Workspace, development builds load from Metro, and a
 * launch that just restarted via `Updates.reloadAsync` (`restartCount > 0`)
 * is already running the applied update. ON_LOAD builds such as Android
 * 0.2.8 already checked natively before JavaScript started.
 */
export const shouldCheckLaunchUpdate = ({
  platform,
  checkAutomatically,
  otaUpdatesEnabled,
  restartCount,
}: {
  readonly platform: string;
  readonly checkAutomatically: string | null;
  readonly otaUpdatesEnabled: boolean;
  readonly restartCount: number;
}): boolean =>
  platform !== "web" &&
  otaUpdatesEnabled &&
  checkAutomatically !== "ON_LOAD" &&
  restartCount === 0;

const fetchReadyUpdate = (
  updates: Pick<OtaUpdateSource, "fetchUpdateAsync">
): Effect.Effect<ReadyUpdate | undefined> =>
  Effect.tryPromise(() => updates.fetchUpdateAsync()).pipe(
    Effect.map(readyUpdateFromFetch),
    Effect.catch((error) =>
      Effect.logWarning(
        "Over-the-air launch update download failed",
        error
      ).pipe(Effect.as(undefined))
    )
  );

/**
 * Checks for an OTA update or rollback on cold start and applies it before
 * showing the app. Keeps `phase` at `"checking"` while asking the server so
 * the static splash stays up when nothing is available, switches to
 * `"updating"` only once an update or rollback needs to be fetched and
 * reloaded, and falls back to `"done"` on offline, error, or timeout. If a
 * slow download finishes after the launch wait expires, or reloading fails,
 * reports the ready update through `onLateReadyUpdate`, for required recovery
 * and a prompt only after a later return to the app.
 */
export const runLaunchUpdate = ({
  updates,
  onPhase,
  onLateReadyUpdate,
  checkTimeoutMs = launchCheckTimeoutMs,
  downloadTimeoutMs = launchDownloadTimeoutMs,
}: {
  readonly updates: LaunchUpdateSource;
  readonly onPhase: (phase: LaunchUpdatePhase) => void;
  readonly onLateReadyUpdate: (update: ReadyUpdate) => void;
  readonly checkTimeoutMs?: number;
  readonly downloadTimeoutMs?: number;
}): Effect.Effect<void> =>
  Effect.gen(function* () {
    const checkOption = yield* Effect.tryPromise(() =>
      updates.checkForUpdateAsync()
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          "Over-the-air launch update check failed",
          error
        ).pipe(Effect.as(undefined))
      ),
      Effect.timeoutOption(checkTimeoutMs)
    );

    const check = Option.getOrUndefined(checkOption);
    if (
      check === undefined ||
      !(check.isAvailable || check.isRollBackToEmbedded)
    ) {
      yield* Effect.sync(() => onPhase("done"));
      return;
    }

    // Already on the embedded update during a rollback: open immediately and
    // record the rollback commit time quietly in the background so any older
    // downloaded update won't launch next time.
    if (check.isRollBackToEmbedded && updates.isEmbeddedLaunch) {
      yield* Effect.sync(() => onPhase("done"));
      const fetched = yield* fetchReadyUpdate(updates);
      if (fetched !== undefined && fetched.kind === "update") {
        yield* Effect.sync(() => onLateReadyUpdate(fetched));
      }
      return;
    }

    yield* Effect.sync(() => onPhase("updating"));
    const fetchFiber = yield* Effect.forkChild(fetchReadyUpdate(updates));
    const fetchedOption = yield* Fiber.join(fetchFiber).pipe(
      Effect.timeoutOption(downloadTimeoutMs)
    );

    if (Option.isNone(fetchedOption)) {
      yield* Effect.sync(() => onPhase("done"));
      const lateReady = yield* Fiber.join(fetchFiber);
      if (
        lateReady !== undefined &&
        !(lateReady.kind === "embedded" && updates.isEmbeddedLaunch)
      ) {
        yield* Effect.sync(() => onLateReadyUpdate(lateReady));
      }
      return;
    }

    const ready = fetchedOption.value;
    if (
      ready === undefined ||
      (ready.kind === "embedded" && updates.isEmbeddedLaunch)
    ) {
      yield* Effect.sync(() => onPhase("done"));
      return;
    }

    const reloaded = yield* reloadIntoUpdate(updates).pipe(
      Effect.as(true),
      Effect.catch((error) =>
        Effect.logWarning("Over-the-air launch reload failed", error).pipe(
          Effect.as(false)
        )
      )
    );
    if (!reloaded) {
      yield* Effect.sync(() => {
        onLateReadyUpdate(ready);
        onPhase("done");
      });
    }
  });
