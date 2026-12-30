# Auth and passkeys

The app signs in against the Workspace's Better Auth. Server behavior (the
`native-sign-in` plugin, the magic-link App Link, the PKCE session handoff,
`ACCOUNT_SWITCH_REFUSED`) is in the `deskohub-workspace-account` skill,
`references/better-auth-configuration.md` (Security settings, "Native app
sign-in"); customer API session and origin checks are in its
`references/customer-http-api.md`. This page covers the app side and the
origins. App paths are relative to `apps/deskohub-mobile/src/auth`.

## Client

- Native: `auth-client.native.ts` builds the Better Auth client at
  `<API origin>/api/auth` with `@better-auth/expo`'s `expoClient` (scheme
  `deskohub`, storage prefix `deskohub`) over Expo SecureStore. It sends the
  `expo-origin` header, which the server trusts as `deskohub://`; native
  requests carry no `Origin`. The customer API transport reads the same
  SecureStore cookie.
- With no session cookie stored, the native client answers `/get-session`
  itself with the `null` the Workspace gateway would send, so a clean install
  settles as signed out without the network (`native-auth-client.ts`). It
  decides below the Expo plugin, from the request the plugin prepared and the
  raw stored record. Anything unclear goes to the server: a session cookie of
  any age, an unreadable or half-written record, a failed second read, a
  caller's own credentials. Explicit sign-in checks use `cache: "no-store"`
  to reach the server before spending a single-use link.
- Keep `expo-network` installed. `@better-auth/expo` imports this optional peer
  when a client's session atom first mounts, which every `/get-session` read
  does. Metro fails a missing module synchronously, past the plugin's catch,
  so without it every sign-in client's session read failed and every
  reauthentication ended as "unavailable" (#1123). Bun rejects the import
  instead, so `native-auth-client.test.ts` pins the dependency.
- Web (the `/app/` bundle): `auth-client.web.ts` uses the site's cookies on the
  same origin and `passkeyClient()`. `web-auth-client.ts` builds it with a
  `customFetchImpl` that reads `globalThis.fetch` on every request: Better
  Auth otherwise keeps the `fetch` it saw at creation, which is before
  `_layout.tsx` runs `initBotId`, and production then refuses every sign-in
  email and code as `BOT_DETECTED`. `web-auth-client.test.ts` pins this.
  The same function ends a `GET /get-session` after 8 s
  (`sessionReadTimeout`), so a stalled server leaves the first open
  `unconfirmed` instead of on the launch screen. A throttled read's retry gets
  8 s of its own after the wait the server asked for. No other request has a
  deadline there.
- A magic link opened in a browser whose account check needs a session read
  stops when that read fails, before it spends the link, and signs nothing out
  (`magicLinkExpectation`).
- Every write to the stored session (sign-in, sign-out, passkey sign-in, web
  verification) runs under `withSessionWriteLock` (`session-write-lock.ts`), so
  concurrent flows can't interleave. A `/get-session` response already in flight can still race a
  sign-out.
- `x-deskohub-locale` on the sign-in code and magic-link verify requests names
  the app locale and seeds a new account's language
  (`sign-in-locale.ts`).

## Native email sign-in

The app never sends the magic-link or code request itself, so BotID stays a
browser check. `native-sign-in.ts` persists a PKCE verifier and state, then
opens the web bundle's `/app/sign-in?native=1` in an in-app auth session:

- Android prefers a Trusted Web Activity (`modules/trusted-web-activity`);
  otherwise `auth-session-browser.service.ts` opens a Custom Tab in a named
  browser package, because the app claims the HTTPS `/app/` App Link and
  Android would otherwise hand the URL back to the app. The Custom Tab uses
  `createTask: false`: in its own task, Android can restore a stale page with
  old PKCE state on retry.
- The customer finishes sign-in in that browser session; the page mints a
  handoff code, returns to `deskohub://auth/callback` or the `/app/auth/callback`
  App Link with code and state, and `auth-callback.ts` exchanges it with the
  verifier.
- The request (`native-handoff-request.ts`) may carry the app's analytics
  answer as `analytics=granted|denied` plus `analytics_decided_at`, the
  stored instant byte for byte. Only a single, valid pair counts; anything
  else drops the answer and keeps the request. The page applies it as the
  analytics reference describes.
- A magic link opened later on the device arrives as the
  `/app/auth/callback?token=…` App Link; the app verifies the token itself with
  its Expo origin. The verification runs on a client of its own over memory
  storage, and only that one request carries the app's session cookie, so the
  Workspace can refuse another account's link before using it up while the
  app's session can't be replaced or ended. `ACCOUNT_SWITCH_REFUSED` keeps the
  current account signed in and the link unused: the app forgets the refused
  attempt, and signing out drops an unfinished reauthentication's guard, so
  the same link signs in after signing out. 0.2.9 and older send no session:
  they use the link up and end its new session themselves.
- The tab normally opens in the app's own task, so the return link to the
  app closes it. On Chrome's first run, Chrome opens it in a task of its
  own (`NEW_TASK | MULTIPLE_TASK | NEW_DOCUMENT`), which the app can't close
  and the back gesture would reveal; the page therefore closes itself
  (`close-tab-on-handoff.ts`) once it has handed off and the app hides it.
  A magic link opened from the mail app in that case never hands off, so
  the page asks the Workspace about it (`sign-in-elsewhere-watch.ts`): it
  keeps the sign-in attempt of each email it sent in this visit and, on the
  code or link step, asks `/sign-in-attempt/status` every 5 s and at once
  when it comes back into view, until the newest link expires, it starts
  over, or it checks a code or finishes a sign-in itself. Failed asks are
  ignored. Once an attempt signed in, it clears the native request, calls
  `window.close()`, and, if the tab stays, shows that the customer is signed
  in in the app (`AppSignInFinishedInAppStep`).
- The page focuses the email field on load, but Chrome raises the keyboard
  only on a tap, in the app's tab as in Chrome itself (checked on the
  emulator, 2026-11-16); neither the TWA nor the Custom Tab launch can
  change that.
- The TWA needs the site's `assetlinks.json` and the app's `asset_statements`
  to agree on the signing key. On a debug-signed build, or on first launch
  before verification finishes, it falls back to a Custom Tab with a visible
  toolbar.

## Web session states

`toAuthSessionState` gives the app one answer about the session:

- `unconfirmed`: a session read failed with anything but a 401, or its answer
  names no session (a Wi-Fi login page). In a browser whose first read hasn't
  succeeded, `useAccountScreensOpen` keeps the signed-in routes and
  `SessionUnconfirmedScreen` offers the read again in place of the account;
  only a real signed-out answer goes to sign-in. The native app treats it as
  signed out, since it restores its stored session without the server.
- `refused`: the browser holds the very session a reauthentication refused.
  `confirmWebAccount` records that session's id in `localStorage`
  (`refused-session.ts`) before it signs out, trying twice; a code's answer
  names no session, so for a code it reads the id once signing out failed. The
  sign-in page shows only `RefusedSessionStep` with a sign-out button, also
  after a reload. The record matches that session alone, so it never needs
  clearing and never affects another session, a signed-out answer or a failed
  read. The rest of the site shares the cookie and doesn't read this record.

`confirmWebAccount` compares the account a reauthentication expects with the
one the sign-in's own answer names (`signed-in-as.ts`): a link's, code's and
passkey's answer all name the user, so no session read decides it. Another
account is refused at once, the expected one accepted. Only an answer that
names nobody, which our server never sends, is left to one read. When that
fails too, or the expected account was never known, the page signs out without
recording a refusal, since the session may well be the customer's own.

## Google sign-in

The Workspace says whether it offers Google at `GET /api/auth/google/status`
(`{ enabled }`); anything but a clear yes, including an older server, hides
the option (`google/google-sign-in.ts`). The button is the standard
secondary `Button` with Google's "G" as its `mark`, after the passkey option.
Reauthentications and locked addresses stay email only.

- Web (`/app/sign-in`): `google/web-google-sign-in.ts` asks Better Auth's
  `POST /api/auth/sign-in/social` (`disableRedirect`, callback and error
  callback both `/<locale>/auth/app-google-return`) for the authorization URL and
  leaves only for HTTPS `accounts.google.com`. BotID screens that request
  (`bot-protection-policy.ts`); `BOT_DETECTED` reads as `automated`. Before
  leaving, the page records the attempt in `localStorage`
  (`google-sign-in-attempt.ts`: return path, the app request's state, 10
  minutes). `prepareAuthLocation` strips Google's return and takes it only
  with that record, once, so a crafted link does nothing. A `pageshow` from
  the back-forward cache clears the busy state.
- Native: the app opens the usual handoff page with `start=google`
  (`signInWithGoogle`); the page leaves for Google at once and, on return,
  mints the handoff with `method=google`. The pending sign-in stores
  `start: "google"` in SecureStore.
- The localized return page is outside Android's verified `/app/` links.
  It replaces the current browser history entry with the fixed app sign-in
  path and reloads in place. Only a fixed failure or cancellation code
  survives. The native fallback can still resume a direct app link for
  an unexpired attempt through `resumeGoogleSignIn`.

## Passkeys

Native ceremonies use `react-native-passkeys` (no config plugin); the web
bundle uses Better Auth's `passkeyClient()`. Both sit behind the
`passkey-ceremonies-layer` platform pair in `passkey/`;
`one-ceremony-at-a-time.ts` keeps native ceremonies from overlapping, and screens use
`use-passkey-ceremony.ts`.

The Workspace resolves the relying party per environment
(`apps/deskohub-workspace/features/account/backend/auth/auth-hosts.ts`):

| Environment | RP ID | Origins |
| --- | --- | --- |
| Production | the customer-facing host, fixed forever (changing it orphans every passkey) | `https://` that host and `android:apk-key-hash:<release key>` |
| Preview | the immutable deployment host | its `https://` origin only |
| Development | `localhost` | `http://localhost:3000`, plus the debug key's `android:apk-key-hash` when `ANDROID_DEBUG_SIGNING_CERT_SHA256` is set |

The release key's hash comes from `nativeApp.androidReleaseCertificate`
(`apps/deskohub-workspace/features/account/backend/auth/native-app.ts`), equal
to `releaseCertificateSha256` in `apps/deskohub-mobile/scripts/release/apk-signature.ts`.
Android Credential Manager also checks `get_login_creds` in the RP host's
`assetlinks.json`, so native passkeys work only with the release APK against
production. Test them on a physical device with a credential provider; whether
an emulator's provider completes the ceremony is unverified. Preview and
emulator checks cover the web bundle's passkeys and the native code paths up
to the ceremony.

## Association files

- `/.well-known/assetlinks.json` grants `get_login_creds` and
  `handle_all_urls` to `cz.deskohub.workspace` with the release fingerprint
  (`apps/deskohub-workspace/features/account/backend/auth/native-app-association.ts`).
  Production's App Link for
  `https://workspace.deskohub.cz/app/` is `autoVerify`; a build aimed at a
  preview adds an unverified filter for that host, which a tester approves in
  the app's Android settings.
  The site pages the app also claims are in
  [web-app-and-android-page.md](web-app-and-android-page.md).
- `/.well-known/apple-app-site-association` (`webcredentials` and `applinks`
  for `/app/*`) needs `APPLE_TEAM_ID` and answers 404 without it. There is no
  Apple account yet, so iOS passkeys and universal links stay unconfigured.
- A third-party app can register `deskohub://` too. Keep secrets out of scheme
  callbacks: a handoff code is useless without the verifier only the app
  holds.
