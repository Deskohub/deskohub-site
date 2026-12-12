import * as Effect from "effect/Effect";
import type { ApkUpdater } from "./apk-updater";
import type { NativeUpdateOffer } from "./native-release";
import { UpdateUnavailable } from "./update-actions";
import type { UpdateActivity } from "./update-activity";
import { configuredWorkspaceUpdateUrls } from "./workspace-update-urls";

const apkUrl = (offer: NativeUpdateOffer) =>
  configuredWorkspaceUpdateUrls.androidApkUrl(offer.versionName);

const hasVerificationMetadata = (offer: NativeUpdateOffer) =>
  offer.apkSha256 !== undefined &&
  /^[0-9a-f]{64}$/i.test(offer.apkSha256) &&
  offer.sizeBytes !== undefined &&
  Number.isSafeInteger(offer.sizeBytes) &&
  offer.sizeBytes > 0;

/**
 * Prepares optional APK offers in the background on unmetered networks. Older
 * release responses without size and digest metadata remain available through
 * the browser link, but are never cached as verified APKs.
 */
export const prepareOptionalApk = Effect.fn("prepareOptionalApk")(function* (
  updater:
    | Pick<ApkUpdater, "cachedPath" | "isOnUnmeteredNetwork" | "download">
    | undefined,
  offer: NativeUpdateOffer
) {
  if (updater === undefined || !hasVerificationMetadata(offer)) return offer;

  const cached = yield* updater.cachedPath(offer);
  if (cached === null && (yield* updater.isOnUnmeteredNetwork())) {
    // A switch to metered data leaves an explicit download available.
    // Other failures wait for the next release check.
    yield* updater
      .download(offer, apkUrl(offer), true)
      .pipe(
        Effect.catch((error) =>
          Effect.fail(error).pipe(Effect.when(updater.isOnUnmeteredNetwork()))
        )
      );
  }
  return offer;
});

/**
 * Downloads and verifies a required APK, asks for Android's install
 * permission when needed, then commits the package installation.
 */
export const installVerifiedApk = Effect.fn("installVerifiedApk")(function* ({
  updater,
  offer,
  reportActivity,
  resume,
  offerStillEligible,
}: {
  readonly updater: ApkUpdater;
  readonly offer: NativeUpdateOffer;
  readonly reportActivity: (activity: UpdateActivity) => void;
  readonly resume: boolean;
  readonly offerStillEligible?: (() => boolean) | undefined;
}) {
  if (!hasVerificationMetadata(offer)) {
    return yield* new UpdateUnavailable();
  }

  if (resume && !(yield* updater.canInstall())) return "denied" as const;

  const cached = yield* updater.cachedPath(offer);
  const path =
    cached ?? (yield* downloadWithProgress(updater, offer, reportActivity));
  const allowed = yield* updater.canInstall();
  if (offerStillEligible?.() === false) return "outdated" as const;
  if (!allowed) {
    yield* updater.openPermissionSettings();
    return "permission" as const;
  }

  reportActivity({ kind: "working" });
  yield* updater.install(path);
  return "installed" as const;
});

const downloadWithProgress = (
  updater: ApkUpdater,
  offer: NativeUpdateOffer,
  reportActivity: (activity: UpdateActivity) => void
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      reportActivity({ kind: "downloading", fraction: 0 });
      return updater.listen(offer.versionCode, (fraction) =>
        reportActivity({ kind: "downloading", fraction })
      );
    }),
    () => updater.download(offer, apkUrl(offer), false),
    (subscription) => Effect.sync(() => subscription.remove())
  );
