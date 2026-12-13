import { Effect } from "effect";
import type * as Updates from "expo-updates";
import { color } from "../ui/tokens";

/** The part of `expo-updates` the update checks use. */
export type OtaUpdateSource = Pick<
  typeof Updates,
  "checkForUpdateAsync" | "fetchUpdateAsync"
>;

/** The part of `expo-updates` used to restart into a downloaded update or rollback. */
export type OtaUpdateReloadSource = Pick<typeof Updates, "reloadAsync">;

/**
 * What a restart launches once a check has fetched it: a downloaded update,
 * or the build's embedded update after the server published a rollback.
 */
export type ReadyUpdate =
  | { readonly kind: "update"; readonly updateId: string }
  | { readonly kind: "embedded" };

/**
 * Solid navy reload backdrop without a native system spinner, matching the
 * splash and launch-update screen while the JS runtime restarts.
 */
export const updateReloadScreenOptions: Updates.ReloadScreenOptions = {
  backgroundColor: color.navy,
  fade: false,
  spinner: { enabled: false },
};

/** Maps a `fetchUpdateAsync` result to what a restart would launch, if anything. */
export const readyUpdateFromFetch = (
  fetched: Updates.UpdateFetchResult
): ReadyUpdate | undefined => {
  if (fetched.isRollBackToEmbedded) {
    return { kind: "embedded" } as const;
  }
  return fetched.isNew
    ? ({ kind: "update", updateId: fetched.manifest.id } as const)
    : undefined;
};

/** Restarts the app into the downloaded update or rollback over the navy reload backdrop. */
export const reloadIntoUpdate = (
  updates: OtaUpdateReloadSource
): Effect.Effect<void, unknown> =>
  Effect.tryPromise(() =>
    updates.reloadAsync({ reloadScreenOptions: updateReloadScreenOptions })
  );

/**
 * Asks the update server for a JS update and downloads it. Resolves what a
 * restart would launch once a new update is ready, and `undefined`
 * otherwise. `expo-updates` reports a rollback as no update available with
 * `isRollBackToEmbedded`; fetching it records the rollback, so the embedded
 * update launches on the next start instead of any downloaded one. An
 * offline device, a rejected signature or a disabled updates module only
 * skips this check.
 */
export const findReadyUpdate = (
  updates: OtaUpdateSource
): Effect.Effect<ReadyUpdate | undefined> =>
  Effect.gen(function* () {
    const check = yield* Effect.tryPromise(() => updates.checkForUpdateAsync());
    if (!(check.isAvailable || check.isRollBackToEmbedded)) {
      return undefined;
    }
    const fetched = yield* Effect.tryPromise(() => updates.fetchUpdateAsync());
    return readyUpdateFromFetch(fetched);
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Over-the-air update check failed", error).pipe(
        Effect.as(undefined)
      )
    )
  );

/** The native request continues when a launch timeout expires. A required
 * update or a foreground check joins it until Expo actually finishes. */
export function sharedOtaRequests(source: OtaUpdateSource): OtaUpdateSource {
  let download: ReturnType<OtaUpdateSource["fetchUpdateAsync"]> | undefined;
  let check: ReturnType<OtaUpdateSource["checkForUpdateAsync"]> | undefined;
  return {
    checkForUpdateAsync: () =>
      (check ??= source.checkForUpdateAsync().finally(() => {
        check = undefined;
      })),
    fetchUpdateAsync: () =>
      (download ??= source.fetchUpdateAsync().finally(() => {
        download = undefined;
      })),
  };
}
