# OTA updates

Installed apps receive JavaScript and asset updates from the Workspace's own
Expo Updates server; native changes still need an APK ([release](../SKILL.md)).
Server code is in `apps/deskohub-workspace/features/mobile-updates`, the app
side in `apps/deskohub-mobile/src/updates`.

## Server

- `GET /api/mobile/updates/manifest` answers Expo Updates protocol 1 multipart
  responses: the newest update for the request's platform and runtime version,
  a `noUpdateAvailable` directive, or a `rollBackToEmbedded` directive.
  `POST /api/mobile/updates` records a publication and requires
  `MOBILE_UPDATES_PUBLISH_TOKEN`.
- The runtime version uses Expo's `fingerprint` policy: an update reaches only
  builds whose native fingerprint equals the one the publish resolved. The
  fingerprint covers the resolved app config, so `MOBILE_UPDATES_CODE_SIGNING`
  and `EXPO_PUBLIC_API_ORIGIN` (through the updates URL) change it.
- Manifests are signed (`rsa-v1_5-sha256`, key id `main`) with the Workspace
  secret `MOBILE_UPDATES_SIGNING_PRIVATE_KEY`; builds that install updates
  embed the matching certificate,
  `apps/deskohub-mobile/code-signing/code-signing-certificate.pem`.
- Assets go straight from the publisher to public Vercel Blob at
  `mobile-updates/assets/<SHA-256>`, never overwritten and cached for a year,
  so a republish reuses them.
- `mobile_update_publications` is append-only history: the newest row for a
  platform and runtime version wins, so there is no pointer to move. Every
  Neon preview branch has its own history, but previews and production share
  one Blob store.

## Publishing

Before planning an OTA, check that some build can receive it:

- `git ls-remote --tags origin 'mobile-v*'` and production's
  `GET /api/mobile/releases/latest` show whether a public release exists. No
  tag and a 404 `no-release` mean no customer got a release APK, so the change
  ships in the first release's APK; only a sideloaded build could still take
  an update.
- For one installed build, pull its APK (`adb shell pm path
  cz.deskohub.workspace`, then `adb pull <path>`) and compare
  `unzip -p <apk> assets/fingerprint` with the runtime a publish of the commit
  resolves. From `apps/deskohub-mobile`, with `EXPO_PUBLIC_API_ORIGIN` as the
  build had it, run `MOBILE_UPDATES_CODE_SIGNING=required bun x --no-install
  expo-updates runtimeversion:resolve --platform android`. An APK whose
  `assets/app.config` has no `updates.codeSigningCertificate` was built
  without update signing and never matches.
- To watch an update arrive, resolve the runtime of the commit before the
  change too. When it equals the target build's, install a `--signing debug`
  build of that commit before the publish; it then takes the update as a
  customer's app would.

`.github/workflows/mobile-ota.yml` is the single production OTA publisher. On pushes to `main` touching mobile runtime files, `bun.lock`, root `package.json`, or `patches/**`, a `decide` job checks out explicit `refs/heads/main` with full history and runs `apps/deskohub-mobile/scripts/release/mobile-ota-trigger.ts` to reject stale reruns and skip docs, tests, web-only platform files (`*.web.*`, `web-sign-in*.ts`), unrelated patches, and lockfile changes that do not affect `apps/deskohub-mobile`'s resolved production dependency closure. Only when `decide` returns `should-publish=true` does `publish` enter the `mobile-ota-main` concurrency group (so skipped lockfile runs never evict a queued mobile publish). Inside `publish`, the job also checks out live `refs/heads/main`, verifies the event commit is on `main`, runs `eas-build-post-install`, and publishes the live `main` tip using the `main`-only `mobile-ota` GitHub environment (`MOBILE_UPDATES_PUBLISH_TOKEN` and `BLOB_READ_WRITE_TOKEN`, without the Android release keystore), so a delayed queued job or a `publish` rerun can never drop or revert a newer `main` OTA. `mobile-ota-workflow.test.ts` and `mobile-ota-trigger.test.ts` pin these invariants.

`mobile-release.yml` runs a `verify-runtime` job before publishing the GitHub Release to check that the APK's embedded `assets/fingerprint` matches `expo-updates runtimeversion:resolve`, and does not publish an OTA itself so a slow tag build can never overwrite a newer `main` OTA with an older commit's JavaScript. A JavaScript-only fix on `main` reaches installed apps automatically through `mobile-ota.yml` whenever nothing native changed since their APK; after a native change they keep their old runtime until the customer installs the new APK, which the update banner offers.

A manual publish runs from `apps/deskohub-workspace`:

```bash
MOBILE_UPDATES_CODE_SIGNING=required \
  bun scripts/publish-mobile-update.ts --project ../deskohub-mobile --target <deployment origin>
```

- Run `bun run eas-build-post-install` in `apps/deskohub-mobile` first, as
  the job does, so the export bundles the compiled catalogs.
- It needs `MOBILE_UPDATES_PUBLISH_TOKEN` and `BLOB_READ_WRITE_TOKEN` for the
  target deployment (and `VERCEL_AUTOMATION_BYPASS_SECRET` for a protected
  deployment). Never publish to a preview: its assets land in the production
  Blob store. Set `EXPO_PUBLIC_POSTHOG_KEY`, `EXPO_PUBLIC_POSTHOG_HOST` and
  `EXPO_PUBLIC_API_ORIGIN` as the target build had them.
- Without `MOBILE_UPDATES_CODE_SIGNING=required` the publish resolves a
  runtime version no release build has.
- `--platform android` (repeatable) limits the platforms; the default is
  Android and iOS. After publishing, the script fetches the manifest as an app
  would and fails unless the deployment serves that update with a signature
  the embedded certificate verifies.
- Publishing to production reaches every customer's app. Do it only through
  a release or with the user's go-ahead.

## Rollback

`--rollback` appends a `rollBackToEmbedded` publication for the runtime
version the checked-out config resolves, with no export and no Blob token, so
run it from the affected release's commit with that release's env. The
manifest route then answers the directive until a normal publish for that
runtime version supersedes it.

The route sends the signed directive to every app on that runtime version,
including one already on its embedded update, which may hold the rolled-back
update downloaded for its next start. `expo-updates` reports the directive as
no update available with `isRollBackToEmbedded` while its commit time is later
than that of the update the app runs, so it keeps reporting it until the app
restarts, and ignores it after the restart or on an APK built after the
rollback. A cold start applies it before launching (see Client); while the app runs,
`findReadyUpdate` (`apps/deskohub-mobile/src/updates/ota-update.ts`)
fetches it, which gives the embedded update the directive's commit time so the
next start launches it over any downloaded update, and the app offers the
usual Restart banner unless it already runs its embedded update. A dismissed
rollback stays hidden for the session and applies at the next cold start.

## Client

The published Android 0.2.8 APK uses `ON_LOAD` with a 15-second native wait.
Keep those settings for exports targeting 0.2.8 so its fingerprint matches.
When `Updates.checkAutomatically` is `ON_LOAD`, skip the JavaScript launch
check because the native loader already checked. Foreground checks still run.

For subsequent APKs, `app.config.ts` sets `checkAutomatically: "ON_ERROR_RECOVERY"`
and `fallbackToCacheTimeout: 0`. The app boots the cached bundle immediately.
On a cold start, JS checks the OTA manifest behind the native splash for up
to 5 seconds. A new bundle or rollback gets up to 15 seconds to download
behind the animated die. The die lands before Expo restarts with a matching
reload image. `restartCount > 0` skips the OTA launch check. A late download
or failed restart keeps the download available for required recovery and
the next cold start. The optional restart prompt waits until the next eligible
foreground OTA check and skips the running bundle. `src/updates/pending-update.ts`
is the one record of that download and of whether a restart is due: launch and
required recovery `keep` a download without prompting, and only a foreground
check (`checkedOnReturn`) makes the restart due. A check ends when the
app closes, because Android can open it again in the same JS runtime.
`expo-updates` runs checks and downloads one at a time, so mocks must too
(`src/updates/testing/one-at-a-time.ts`). Keep native splash and
reload fades off so the stationary mark cannot overlap the animated die.
When the session is restored, `LaunchHost` reveals the mounted navigator once.

Android release builds also read `GET /api/v1/config` on startup and foreground
and send `x-deskohub-app-version: <versionCode>/<jsApiVersion>` on customer
requests. Workspace returns HTTP 426 for unsupported versioned clients.
`MOBILE_MIN_SUPPORTED_VERSION_CODE` and `MOBILE_MIN_SUPPORTED_JS_API_VERSION`
default to zero. Missing headers keep legacy clients working. Keep the
minimums at zero until a compatible signed update is available. The JS API
version lives in `src/updates/app-version.ts`. Native requirements take
priority. A JS requirement gets one automatic attempt after launch checks
settle, with manual retry on failure and escalation to an available APK
if no compatible bundle is offered. Required failures keep routes closed.
A fresh APK is necessary for the installer module and its manifest permissions.

`app/_layout.tsx` mounts `UpdateBanner`. `use-update-prompt.ts` records an
applied update on launch, and `scheduleUpdateChecks` (`update-check.ts`) plans
the JS checks: launch checks only for a newer APK on Android, and returning to
the foreground at least 15 minutes after launch or the previous check runs
every planned check, so the OTA banner offers an update or rollback
published while the app ran, including while it waited in the background. On Android it also reads
`GET /api/mobile/releases/latest` and compares its `versionCode` with the
installed build: a newer APK takes precedence. The Android installer can prefetch on unmetered networks and verifies the size and SHA-256 from the release manifest. Granting install permission resumes the pending eligible install. Older builds can use the browser download. An OTA update restarts the app on accept, and dismissal lasts for the session. An app that an updater or store
installed (`src/updates/updater-install.ts`: Obtainium, F-Droid clients,
Google Play) skips the APK check and leaves new versions to that installer;
one installed from a browser or file manager keeps it. A rollback offers the
same restart into the embedded update. iOS checks OTA only. The restart
applies a downloaded update or fetched rollback at once; otherwise it takes
effect at the next cold start.

Development clients load from Metro and never take OTA updates. Before a tag,
the one OTA check is a release-shaped build (`--signing debug`) against
production: launch it and the manifest request gets a signed 200
`noUpdateAvailable` and no banner. The banner after a real update, and the
native-update prompt against a real release, are on the physical-device
checklist ([release](../SKILL.md#physical-device-checklist)); short of a
release, the prompt can only be exercised against a clearly labelled local
stub of `/api/mobile/releases/latest`.
