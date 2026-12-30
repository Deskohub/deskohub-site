# Analytics

The app reports to the site's PostHog project under the site's consent and
identity rules (`deskohub-workspace-account` skill,
`references/posthog-identity-privacy.md`). That reference describes the
browser SDK; this page covers what differs in the app. Paths are relative to
`apps/deskohub-mobile/src`.

## Setup

- `analytics/analytics-root.tsx` (mounted by `app/_layout.tsx`) reads
  `EXPO_PUBLIC_POSTHOG_KEY` and `EXPO_PUBLIC_POSTHOG_HOST` at build time and
  tags events with the site's `deployment.environment.name` values. A missing
  or invalid key or host turns analytics off, which is the normal state of
  local and dev builds. Release builds get them from the repository variables
  `POSTHOG_PROJECT_TOKEN` and `POSTHOG_HOST`.
- `analytics/posthog-client.ts` loads `analytics/posthog-sdk-client.ts`, which
  creates the `posthog-react-native` client, only after analytics consent: the
  SDK is a separate file in the web bundle, and the constructor already
  fetches remote config. Import the SDK nowhere else. A withdrawal while it
  loads builds no client and clears the stored state. Autocapture, surveys,
  session replay and exception capture are off; screen views come from Expo
  Router route patterns, without query parameters.
- In the web bundle, `analytics/other-posthog-sdk.ts` keeps app analytics off
  when the page already runs the site's `posthog-js`, so events are never
  captured twice.
- A refusal with no running client clears the SDK's stored state
  (`clearPostHogStoredState`: the two AsyncStorage keys posthog-react-native
  uses with file persistence, rechecked on SDK upgrades), so a withdrawn
  identity or queued event never returns with the next client. After a withdrawal no
  client starts until the old client's shutdown or this clearing has
  succeeded: a grant retries a failed clearing first, and if that fails too
  its analytics stays off and its events are dropped until the next refusal
  or reconnect.

## Consent

`consent/` uses the site's categories (necessary, analytics, marketing,
preferences). Native keeps one AsyncStorage record (`categories`, `decidedAt`,
`locale`); the web bundle reads and writes the site's `cc_cookie` on the
shared origin and rereads it when the page regains focus. It saves under the
site's banner revision, `consentBannerRevision` from
`@deskohub/workspace-customer-api/consent-banner`, and reads a copy saved
under another revision as no choice, as the site does; the Workspace's
`consent-banner-revision.test.ts` pins that copy to `getConsentBannerRevision()`,
so update it there when the privacy notice or cookie policy changes. No choice yet shows
the prompt; a malformed or unreadable record, or one without a valid
`decidedAt`, counts as no consent. `decidedAt` is kept exactly as stored,
because an account decision stored with the account's instant must be sent
back byte-identical.

The prompt shows only while a screen is drawn (`useScreenShown`,
`ui/screen-shown.ts`). The web export loads each route's code after the root
layout mounts, and `/` or a closed guard only redirects, so without this the
prompt shows alone first. Shared frames such as `ScrollScreen` render
`<ScreenShown />`; a screen that draws its own frame must render it too, or
the prompt never shows over it (`ui/screen-shown.test.tsx`).

### Account sync (native only)

The privacy reference's ledger section covers the server side.

- `consent/account-consent-sync.ts`: while the signed-in account's screens
  are mounted (`AccountConsentSyncRoot` in `app/(account)/_layout.tsx`), the
  app sends its choice (`analytics`, stored `decidedAt`, stored `locale` or
  the app's) or `null` to `syncAnalyticsConsent`. Triggers: the account
  registry mounting (session restore, sign-in, which also mirrors a choice
  made while signed out), a customer answer or the first storage read, and
  every return to the foreground (`platform/app-foreground.ts`). A newer
  sync interrupts an older one.
- It applies `withdraw` only over a choice that accepted analytics and
  `grant` only where there was no choice (analytics on, other optional
  categories off), both dated at the answered instant, and only when the
  device's choice and the signed-in account are unchanged since the request.
  A failure changes nothing and shows nothing; the next trigger retries.
- The hold (`consent/account-consent-check.ts`): a signed-in account is held
  until its check settles, from session start and again from each foreground
  `AppState` event (set synchronously, before the SDK's own flush). A check
  covers only the device choice it settled for, and `holds` reads that choice
  itself, so a new choice (the prompt's answer, a storage read) is held from
  the moment it is stored, whatever order consent subscribers run in, until
  its own sync settles. An account decision the device takes
  (`takeAccountDecision`: a sync's answer or a Legal save) settles the check
  for the stored answer. While held the controller starts no client,
  identifies nothing and keeps captures and screens in its outbox, and an
  identified client's network is paused (`holdNetwork`), so its queued events
  and its app-state flushes wait. A withdrawal applied meanwhile discards all
  of it; a settled or failed (or timed-out) sync releases it. The consent
  prompt waits while the stored session is restored and until the rendered
  account's own first check settles (`useConsentPromptWaits`), so a new
  account never sees it a frame early. Not covered: requests already in
  flight, the SDK's flush when the app leaves the foreground, and
  `$feature_flag_called` events `getFeatureFlag` queues while a foreground
  hold pauses an identified client (they wait with the network and a
  withdrawal drops them).
- The web bundle doesn't sync, hold or gate the prompt: its consent is the
  site's cookie, which the site mirrors at sign-in and on each signed-in page
  and withdraws there.

### Page the native app opened (web only)

While the native sign-in request is live in the web bundle (the page the app
opened, or the tab its sign-in email opens), analytics and the prompt follow
`consent/app-analytics-gate.web.ts`, read once per page load:

- The prompt never shows.
- With the app's carried answer, the gate reports `loading` until it is
  merged into `cc_cookie` (`carriedAnalyticsDecision`, then
  `applyAppDecision`, change `app`). Where the browser holds no choice, the
  page takes the app's answer in either direction. Otherwise it applies the
  account sync's rule (`decisionToTake`): a withdrawal over a grant, never a
  grant over a refusal. It keeps the other categories and dates the cookie at
  the app's instant, unchanged.
- Without an answer, analytics stays off on the page (`undecided`, or
  `denied` over a stored refusal so stale SDK state clears) and nothing is
  written: no answer is consent, and the site's grant isn't the app's.

### Analytics preference

The Legal screen (`account/legal/analytics-preference.ts`) shows the
signed-in account's preference (`getAnalyticsPreference`) whatever its
profile's state, as the site does (only marketing consent needs a linked
profile), and saves it
(`saveAnalyticsPreference`, app locale). The saved `{granted, decidedAt}`
becomes this device's choice in either direction, unless the choice or the
account changed during the save (the web preference row's rule). While the
screen is mounted it reads the preference again on each return to the
foreground (`followAnalyticsPreference`), so a withdrawal made on the site
shows there as the account sync applies it. A failed read shows
"unavailable", never "off".

## Events, identity and flags

- `analytics/events.ts` is the typed event module (screen view, sign-in
  started and completed, booking started and submitted, access PIN viewed,
  update applied). Add an event there with closed property types; never send
  free text, emails or reservation details (the event and property limits in
  the PostHog reference apply).
- Each event has a production caller, and `analytics/events.test.ts` fails
  for one without. Native email sign-in records "sign-in started" (`link`)
  when the auth session opens, since the web page sends the email; the
  passkey option records `passkey` when its ceremony starts. "sign-in
  completed" takes the method the web page names on the handoff
  (`auth/auth-callback.ts`): `link`, `code` or `passkey`, or `continue` when
  the customer taps "Continue as <account>" and the page hands over its
  existing session, so a re-sign-in without a new email still completes.
  A handoff with no method, from an older web bundle, records nothing.
  The start's method is the entry point and the completion's is the method
  used, so compare methods on completions, not across the two steps.
  "access PIN viewed" fires per focus of the access screen. "update applied"
  (`updates/applied-update.ts`) fires on the first launch of a downloaded
  update, compared with the update id the previous launch stored; embedded
  launches (rollback, emergency launch, new APK) never record it.
- Identity is `workspace-account:<accountId>`, the site's identifier, so app
  and site events join one person. It stays pending until the stored session
  is restored (and, on native, until the account sync's hold releases it),
  resets on sign-out or account switch before the new identity
  applies, and marks test and non-production accounts internal.
- `analytics/feature-flags.ts`: `useFeatureFlagEnabled(flag, fallback)`
  returns the fallback until the identity's flags load, without consent, and
  after withdrawal. Register client-only keys in `analytics/client-feature-flags.ts`
  before using the hook. An empty list disables remote flags in the SDK
  constructor, including implicit reloads on identify and reset. Only a
  production client with registered keys reloads on identity changes.
- Workspace releases come from the Customer API. Each send rechecks the
  device grant, consent hold, session and account scope. Send only the current
  banner revision in `x-deskohub-analytics-consent` to the configured API
  origin when eligible. Keep it off auth requests. The server independently
  checks the signed-in account and its latest preference. In release-gated
  atoms use `refreshOnAccountConsentChange` to refresh on a settled transition
  and avoid repeated reads on unchanged foreground checks. See
  `deskohub-workspace-feature-flags` for the evaluation policy.
