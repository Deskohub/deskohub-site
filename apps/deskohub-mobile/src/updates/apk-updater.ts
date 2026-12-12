import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";
import type { NativeUpdateOffer } from "./native-release";
import { UpdateUnavailable } from "./update-actions";

const method = Schema.instanceOf(globalThis.Function);
const decodeModule = Schema.decodeUnknownOption(
  Schema.Struct({
    isOnUnmeteredNetwork: method,
    getCachedApkPath: method,
    downloadAndVerifyApk: method,
    canRequestPackageInstalls: method,
    openInstallPermissionSettings: method,
    installApk: method,
    openInstallerApp: method,
    addListener: method,
  })
);

const decodeProgress = Schema.decodeUnknownOption(
  Schema.Struct({ versionCode: Schema.Int, fraction: Schema.Finite })
);

/**
 * Read the optional Android APK updater. The native module is absent on web,
 * iOS, and older installed builds, which can still use the browser fallback.
 */
export function readApkUpdater() {
  if (Platform.OS !== "android") return;
  const raw: unknown = requireOptionalNativeModule("DeskohubApkUpdater");
  const decoded = decodeModule(raw);
  if (Option.isNone(decoded)) return;
  const native = decoded.value;
  const call = (name: keyof typeof native, args: readonly unknown[] = []) =>
    Effect.tryPromise(
      () => Reflect.apply(native[name], raw, [...args]) as Promise<unknown>
    );

  return {
    isOnUnmeteredNetwork: () =>
      call("isOnUnmeteredNetwork").pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Boolean))
      ),
    cachedPath: (offer: NativeUpdateOffer) => {
      const identity = apkIdentity(offer);
      if (identity === undefined) return Effect.succeed(null);
      return call("getCachedApkPath", identity).pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(Schema.NullOr(Schema.NonEmptyString))
        )
      );
    },
    download: Effect.fn("downloadApk")(function* (
      offer: NativeUpdateOffer,
      url: string,
      unmeteredOnly: boolean
    ) {
      const identity = apkIdentity(offer);
      if (identity === undefined) {
        return yield* new UpdateUnavailable();
      }
      return yield* call("downloadAndVerifyApk", [
        url,
        ...identity,
        unmeteredOnly,
      ]).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.NonEmptyString))
      );
    }),
    canInstall: () =>
      call("canRequestPackageInstalls").pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Boolean))
      ),
    openPermissionSettings: () =>
      call("openInstallPermissionSettings").pipe(Effect.asVoid),
    install: (path: string) => call("installApk", [path]).pipe(Effect.asVoid),
    openInstaller: (name: string | null, url: string | null) =>
      call("openInstallerApp", [name, url]).pipe(Effect.asVoid),
    listen: (versionCode: number, onProgress: (fraction: number) => void) =>
      Reflect.apply(native.addListener, raw, [
        "DeskohubApkDownloadProgress",
        (event: unknown) => {
          const progress = decodeProgress(event);
          if (
            Option.isSome(progress) &&
            progress.value.versionCode === versionCode
          ) {
            onProgress(Math.max(0, Math.min(1, progress.value.fraction)));
          }
        },
      ]) as { remove: () => void },
  };
}

const apkIdentity = (offer: NativeUpdateOffer) => {
  if (
    offer.apkSha256 === undefined ||
    offer.sizeBytes === undefined ||
    !/^[0-9a-f]{64}$/i.test(offer.apkSha256) ||
    !Number.isSafeInteger(offer.sizeBytes) ||
    offer.sizeBytes <= 0
  ) {
    return undefined;
  }
  return [offer.versionCode, offer.apkSha256, offer.sizeBytes] as const;
};

export type ApkUpdater = NonNullable<ReturnType<typeof readApkUpdater>>;
