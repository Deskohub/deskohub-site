import { Effect } from "effect";
import { FetchHttpClient, type HttpClient } from "effect/http";
import { nativeBuildVersion } from "expo-application";
import * as Linking from "expo-linking";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { AppState } from "react-native";
import { installingPackageName } from "../../modules/install-source";
import type { readApkUpdater } from "./apk-updater";
import { requirements, type UpgradeRequired } from "./app-version";
import { installVerifiedApk } from "./native-install";
import { checkNativeRelease, type NativeUpdateOffer } from "./native-release";
import { type ReadyUpdate, reloadIntoUpdate } from "./ota-update";
import { appRestart, launchUpdates } from "./reload-source";
import {
  canInstall,
  requiredBundle,
  UpdateUnavailable,
} from "./update-actions";
import type { UpdateActivity } from "./update-activity";
import type { UpdatePrompt } from "./update-prompt";
import { installedByUpdater } from "./updater-install";
import { configuredWorkspaceUpdateUrls as urls } from "./workspace-update-urls";

const browser = (url: string) => Effect.tryPromise(() => Linking.openURL(url));
const findRelease = Effect.fn("findRelease")(function* (minimum: number) {
  const result = yield* checkNativeRelease({
    installedBuildVersion: nativeBuildVersion,
    latestReleaseUrl: urls.latestReleaseUrl,
  });
  if (result.kind !== "newer" || result.offer.versionCode < minimum)
    return yield* new UpdateUnavailable();
  return result.offer;
});

export function useUpdateActions({
  requirement,
  prompt,
  ready,
  settled,
  release,
  updater,
}: {
  readonly updater: ReturnType<typeof readApkUpdater>;
  readonly requirement: UpgradeRequired | undefined;
  readonly prompt: UpdatePrompt | undefined;
  readonly ready: ReadyUpdate | undefined;
  readonly settled: boolean;
  readonly release: NativeUpdateOffer | undefined;
}) {
  const [manager] = useState(() => {
    const name = installingPackageName();
    return installedByUpdater(name) ? name : null;
  });
  const [activity, setActivity] = useState<UpdateActivity>({ kind: "idle" });
  // A background check can replace an offer while its installer is open.
  // Keep the progress, retry and dismissal attached to the accepted offer.
  const [accepted, setAccepted] = useState<UpdatePrompt>();
  const visiblePrompt =
    activity.kind === "idle" ? prompt : (accepted ?? prompt);
  const pending = useRef<NativeUpdateOffer | undefined>(undefined);
  const active = useRef(false);
  const downloaded = useRef<ReadyUpdate | undefined>(undefined);
  const attempted = useRef(false);
  const run = (
    work: Effect.Effect<unknown, unknown, HttpClient.HttpClient>,
    keepError = false
  ) => {
    if (active.current) return;
    active.current = true;
    if (!keepError) setActivity({ kind: "working" });
    Effect.runFork(
      work.pipe(
        Effect.tap(() =>
          Effect.sync(() =>
            setActivity((current) =>
              current.kind === "permission"
                ? current
                : { kind: keepError ? "error" : "idle" }
            )
          )
        ),
        Effect.catchCause(() =>
          Effect.sync(() => setActivity({ kind: "error" }))
        ),
        Effect.ensuring(
          Effect.sync(() => {
            active.current = false;
          })
        ),
        Effect.provide(FetchHttpClient.layer)
      )
    );
  };
  const install = Effect.fnUntraced(function* (
    offer: NativeUpdateOffer,
    resume = false
  ) {
    const eligible = () => canInstall(offer, requirements.get());
    if (!eligible()) return yield* new UpdateUnavailable();
    if (!updater || !offer.apkSha256 || !offer.sizeBytes)
      return yield* browser(urls.androidApkUrl(offer.versionName));
    const result = yield* installVerifiedApk({
      updater,
      offer,
      reportActivity: setActivity,
      resume,
      offerStillEligible: eligible,
    });
    if (result === "permission") {
      pending.current = offer;
      setActivity({ kind: "permission" });
    } else if (result === "denied" || result === "outdated")
      return yield* new UpdateUnavailable();
  });
  const resume = useEffectEvent(() => {
    if (!pending.current || active.current) return;
    const offer = pending.current;
    pending.current = undefined;
    if (canInstall(offer, requirements.get())) run(install(offer, true));
    else setActivity({ kind: "idle" });
  });
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") resume();
    });
    return () => subscription.remove();
  }, []);
  const applyRequired = Effect.fnUntraced(function* (current: UpgradeRequired) {
    if (current.reason === "js") {
      const update = yield* requiredBundle(
        launchUpdates,
        downloaded.current ?? ready
      );
      if (requirements.get()?.reason === "native") return;
      if (update) {
        downloaded.current = update;
        return yield* reloadIntoUpdate(launchUpdates);
      }
      const next = yield* findRelease(current.minSupportedVersionCode);
      requirements.report({
        ...current,
        minSupportedVersionCode: next.versionCode,
        reason: "native",
      });
      return;
    }
    if (manager) {
      if (updater) return yield* updater.openInstaller(manager, null);
      return yield* browser(urls.androidPage);
    }
    const offer =
      release && canInstall(release, current)
        ? release
        : yield* findRelease(current.minSupportedVersionCode);
    yield* install(offer);
  });
  const runRequired = useEffectEvent((current: UpgradeRequired) =>
    run(applyRequired(current))
  );
  useEffect(() => {
    if (
      activity.kind === "working" ||
      activity.kind === "downloading" ||
      requirement?.reason !== "js" ||
      !settled ||
      attempted.current ||
      active.current
    )
      return;
    attempted.current = true;
    runRequired(requirement);
  }, [requirement, settled, activity.kind]);
  const accept = () => {
    const current = requirements.get();
    if (current) run(applyRequired(current));
    else if (visiblePrompt && !active.current) {
      setAccepted(visiblePrompt);
      run(
        visiblePrompt.kind === "native-release"
          ? install(visiblePrompt)
          : reloadIntoUpdate(appRestart)
      );
    }
  };
  const allowBrowser =
    (activity.kind === "error" &&
      (!!requirement || visiblePrompt?.kind === "native-release")) ||
    (requirement?.reason === "native" &&
      manager !== null &&
      activity.kind === "idle");
  const browserOffer =
    !requirement && visiblePrompt?.kind === "native-release"
      ? visiblePrompt
      : release;
  const fallback = allowBrowser
    ? () =>
        run(
          browser(
            browserOffer && canInstall(browserOffer, requirements.get())
              ? urls.androidApkUrl(browserOffer.versionName)
              : urls.androidPage
          ),
          activity.kind === "error"
        )
    : undefined;
  return {
    prompt: visiblePrompt,
    activity,
    accept,
    fallback,
    clear: () => setActivity({ kind: "idle" }),
  };
}
