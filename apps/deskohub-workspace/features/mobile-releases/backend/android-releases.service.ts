import "server-only";

import type { MobileReleaseLookupError } from "@deskohub/workspace-backend/features/mobile/android-release-lookup";
import type { AndroidRelease } from "@deskohub/workspace-domain/features/mobile/android-release";
import { Context, type Effect, Layer, type Option } from "effect";
import { loadAndroidRelease } from "./android-release-version.server";
import { loadLatestAndroidRelease } from "./latest-android-release.server";

interface IAndroidReleases {
  /** The newest APK GitHub offers; `None` when no mobile release is usable. */
  readonly latest: Effect.Effect<
    Option.Option<AndroidRelease>,
    MobileReleaseLookupError
  >;
  /** The APK of one version; `None` when that version has no usable release. */
  readonly release: (
    versionName: string
  ) => Effect.Effect<Option.Option<AndroidRelease>, MobileReleaseLookupError>;
}

/** The Android releases the mobile app and the download page offer. */
export class AndroidReleases extends Context.Service<
  AndroidReleases,
  IAndroidReleases
>()("@deskohub-workspace/mobile-releases/AndroidReleases") {
  static Default = Layer.sync(this, () => ({
    latest: loadLatestAndroidRelease(),
    release: loadAndroidRelease,
  }));
}
