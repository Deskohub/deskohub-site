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

`.github/workflows/mobile-ota.yml` is the single production OTA publisher. An app must never reach phones before the server it was written against, so it publishes only what the live server covers:

- **Live server**: the commit of the production release confirmed last. The proof is a successful `cutover` job in `deploy-workspace-production.yml`, read from GitHub by `apps/deskohub-mobile/scripts/release/live-server-release.ts`. That job succeeds only when every provider the release deploys to serves it (Vercel, and Cloud Run while `WORKSPACE_GCP_PRODUCTION_BACKEND_DEPLOY` is on), every check passed and the result was recorded. Renaming the job or giving it a display name breaks the lookup; `mobile-ota-workflow.test.ts` fails then.
- **Covered commits**: the live commit, then each commit on `main` after it up to the first that needs a server release. That is one touching a path that starts a release, read from the release workflow itself, outside `apps/deskohub-mobile/**`. App-only changes start a release too, because the website ships the same app as the PWA, but they go out to native apps at once. Every other change that starts a server release waits, `packages/**`, `patches/**` and `bun.lock` included. An app-only change that lands on top of a waiting server change waits with it.
- **When it runs**: when a server release ends, whatever its result, and on pushes to the app's own files. Nothing polls. A run whose own commit isn't covered yet stops; the release that covers it starts the next run.
- **What it publishes**: the newest covered commit, built from that commit's checkout. Each update records its commit in the manifest's `metadata.commit`. Per platform, the run compares it with the commit installed apps receive now. It never replaces a newer app, and publishes nothing when `mobile-ota-trigger.ts` finds no change in the native bundle between the two. If the published commit isn't on `main`, the two can't be compared: the run fails, and so does every later one, until someone starts the workflow with `commit` set to the commit the error names.

`decide` needs no secrets. `publish` queues in the `mobile-ota-main` concurrency group with the `main`-only `mobile-ota` environment (`MOBILE_UPDATES_PUBLISH_TOKEN` and `BLOB_READ_WRITE_TOKEN`, without the Android release keystore) and selects the commit again there. A replaced or rerun job therefore publishes the newest covered commit, or nothing. If a run fails, start the workflow by hand without inputs. The next run whose own commit is covered would also make up for it, but that can take a while: the run after a failed server release stops, even when an earlier app-only change is still unpublished.

`mobile-ota-release.test.ts` and `mobile-ota-workflow.test.ts` pin these rules. To see what a run would do now, without publishing, from the repository root:

```bash
git fetch origin main
GITHUB_TOKEN="$(gh auth token)" GITHUB_API_URL=https://api.github.com \
  GITHUB_REPOSITORY=Deskohub/deskohub-site \
  bun apps/deskohub-mobile/scripts/release/mobile-ota-release.ts select --main origin/main
```

### When a server release fails or is rolled back

- **The release run fails or rolls itself back**: do nothing. Its app was never published, so installed apps still match the server that serves again.
- **Someone rolls the server back by hand, after its release was confirmed**: its app may be out, and GitHub still shows that release as live. The workflow can't see this, so a person decides. Older JavaScript can meet newer data on the phone, which is why nothing is republished automatically.
  1. Find the commit of the server that serves now. If its app matters for the failure, run the workflow with `commit` set to it. That replaces the newer app.
  2. When that run has ended, disable the workflow (`gh workflow disable mobile-ota.yml`), or the next app-only push publishes the withdrawn app again. A disabled workflow can't be started by hand either.
  3. Merge nothing that starts a server release, app-only changes included, until `main` has the revert or the fix. Every such release deploys all of `main`, so it puts the withdrawn server back.
  4. Merge the revert or the fix. Once its server release is confirmed live, enable the workflow and start it without inputs.
- **A server change is reverted on `main`**: automatic runs need nothing. They publish the newest covered commit, which has the revert too. Don't publish an older commit by hand with `commit`: the check compares history, not content, so it accepts a commit whose server change was reverted since.
- **Someone runs an older release again**: it counts as live, and no older app replaces the newer one. Republish with `commit` if the older server needs its app.

### Publish by hand

Publishing reaches every customer's app, so do it only with the user's go-ahead. Run "Mobile OTA update" from `main`:

- No inputs: what an automatic run would publish.
- `commit`: exactly that commit, a full SHA on `main` that the live server covers. Check first that no server change it needs was reverted since; the run can't see that. It publishes even over a newer app or a rollback.
- `commit` with `skip-server-check`: an emergency publish. Nothing checks the server, and the run carries a warning. First check yourself that the live server accepts everything the app sends. The automatic runs leave that app in place until a newer commit is covered.

`mobile-release.yml` runs a `verify-runtime` job before publishing the GitHub Release to check that the APK's embedded `assets/fingerprint` matches `expo-updates runtimeversion:resolve`, and does not publish an OTA itself so a slow tag build can never overwrite a newer `main` OTA with an older commit's JavaScript. A JavaScript-only fix on `main` reaches installed apps automatically through `mobile-ota.yml`, once the server it needs is live, whenever nothing native changed since their APK; after a native change they keep their old runtime until the customer installs the new APK, which the update banner offers.

Without GitHub Actions, a publish runs from `apps/deskohub-workspace`, with the commit to publish checked out. This path checks nothing about the server. The update records the checked-out commit, and later runs compare theirs with it. So publish only from a clean checkout of a commit on `main`. A hotfix goes to `main` first; from any other commit, every later automatic run fails:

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
- `--published <file>` publishes nothing. It writes what installed apps receive
  now, with each update's commit, to a JSON file.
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

An automatic run leaves a rollback in place until a commit made after it
changes the app. A fix that was already on `main` when you rolled back needs a
run with its `commit`.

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
On a cold start, JS checks the OTA manifest for up to 5 seconds. The native
splash covers the first `launchFeedbackDelayMs` (`src/updates/launch-flow.ts`).
After that a launch still checking or restoring the session shows the same
logo, held still, with a status line. It never delays opening the app, and
the logo stays still so the reveal needs no landing. If an update ends without
a restart while other launch work runs, its die lands at once and the launch
waits the same way. A new bundle or rollback gets up to 15 seconds to download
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
