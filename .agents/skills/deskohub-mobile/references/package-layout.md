# Package layout and checks

Paths are relative to `apps/deskohub-mobile`.

## Layout

- `app/` holds the Expo Router routes. `app/_layout.tsx` gates the signed-in
  routes and mounts analytics, locale, customer-data cleanup and the update
  banner. `app/(account)/(tabs)` holds the Today, Find space, My bookings and Account
  tabs, listed once in `src/navigation/account-tabs.ts` (route name, address, icon
  and title) for the custom `TabBar` (`src/ui/tab-bar.tsx`) and the wide-screen
  `NavigationRail`; Find space's root is
  the choice of spaces, while booking a space and checkout stack outside the
  tab bar in `app/(account)/book`. A hidden tab (`href: null`) that gains
  focus redirects to the initial tab, so keep screens without the bar out of
  `(tabs)`. `app/(account)/index.tsx` sends `/` to the start tab
  (`src/routing/start-tab.ts`). Expo Router ignores a navigator's dynamic
  `initialRouteName` (only `unstable_settings` counts), so the tabs use
  `backBehavior="none"` and `src/routing/back-to-start-tab.ts` handles
  Android back at a tab root. `app/dev/effect-smoke.tsx` is a
  development-only screen (an Account tab row when `__DEV__`) that runs the
  `src/smoke` cases (Effect, Paraglide, `Intl`) on the device's Hermes.
- `app/+native-intent.ts` maps an incoming `https://<host>/app/<route>` App
  Link to its route: native ignores the web `baseUrl` (`/app`), so every App
  Link needs this mapping. `index.ts` sanitizes incoming auth URLs before the
  router sees them.
- `src/` is split by feature: `account/`, `auth/`, `booking/`, `analytics/`,
  `consent/`, `customer-api/`, `i18n/`, `routing/`, `updates/`, `platform/`,
  shared `ui/`, `smoke/` and `testing/`, plus `theme.ts` and the font helpers.
  A `*.native.ts` / `*.web.ts` pair splits a module by platform; Metro picks
  the file, and the platform-neutral name is what callers import.
- `src/customer-api/` is the data layer: `CustomerApi` wraps
  `makeWorkspaceCustomerApiClientWithTeamTable` from `@deskohub/workspace-customer-api`,
  and `customer-data-live.ts` composes it with `CustomerAuthApi`, the platform
  transport, the account-read budget, account scope and session recheck per
  signed-in account. Screens read through these Effect services, never with
  their own `fetch`.
- A screen that must stay true reads again on return through
  `src/account/reservations/refresh-on-return.ts`, never with a timer of its
  own: answers under a minute old and the read budget hold it back. A screen
  that changes an order marks an open booking `orderChanged`, as coming back to
  it otherwise continues the same visit.
- Run every account read through `customerRead({ accountRead: true })`. Once
  the server refuses one, none is sent for its `retryAfterSeconds`, the
  customer's retries included: the account shares one wait in
  `AccountReadBudget`. Measure waits with `src/platform/elapsed-time.ts`, never
  by comparing a server time with the device's clock. The door PIN counts as
  an account read too, but is always sent (`sentWhileRefused`), as the customer
  may be at the door; reads of it that the customer didn't ask for go through
  `refreshPinAutomaticallyAtom`.
- `AsyncView` keeps the last content under a failure; give it a
  `fallback` when the app knows something without the answer.
- `openOrdersAtom` (`src/booking/checkout/open-orders.ts`) keeps every order
  this app holds or has sent until the server settles it, in the account's
  memory. `reservationGroups` first makes one set of rows from the list's
  rows and these orders, each with its newest outcome (`knownReservations`),
  then groups, sorts and features them by the time now. My bookings and Today
  share it: never add an order to groups already made, or read the account
  again only to show an order the app knows. A checkout refreshes the reservations after a payment
  may have been taken, not after an unpaid review is left.
- Only `ordersAfterAnswer` removes an open order on a read. Run every new read
  that names orders through it. A row missing from the list
  proves no end, unless the list had an outcome for the order before. An
  order's `attempt` changes only when it is paid again. A read asked before the
  attempt began says nothing of it; one asked during it always ends the order
  when it says cancelled, and nothing asked earlier brings it back. Show a
  new list in the same update that settles its orders, before saving it.
- A held, unpaid booking can be paid only with its signed checkout, which its
  `Held` entry carries. Never offer payment for a held order without it: a new
  checkout would make a second order.
- Once a submission may have reached the server, the order is `Sent`: every
  screen of it shows its status instead of Pay, until the server says that
  nothing was taken. After a restart there is nothing to pay from, and the
  server answers a repeated submit with the existing payment.
- Count a hold down by `WorkspaceClock` (`src/customer-api/workspace-clock.ts`),
  which learns the server's time from `holdRemainingSeconds`, but show the
  server's own `holdExpiresAt`, unshifted, in Prague time. At zero read the
  order: only the server's status ends a hold or offers to book again.
- The door PIN is never stored on the device. Where it can't be read, show
  `PinOfflineNote`. Open the contact form about a booking with
  `openBookingContact`: its address carries the booking's reference, never
  the customer's name or email.
- A change the server answers unclearly (503, or no readable answer) may have
  applied. Never report it as done or failed from that answer. Settle it in the
  write with `whenUnclear` or `settleChange` (`customer-request.ts`): read what
  the server holds now, then answer saved, not saved, or can't tell.
- `messages/*.json` and `project.inlang/` are the Paraglide source (`en-US`
  base, `cs-CZ`); `i18n:compile` writes `src/i18n/paraglide/`, which is
  git-ignored, so compile before Metro, typecheck or tests (the Turbo tasks do
  it).
- Import copy as `m` from `src/i18n/messages.ts`, never from
  `src/i18n/paraglide/`: Paraglide's index imports every locale into the first
  download. On the web each locale is its own file
  (`src/i18n/message-catalogs.web.ts`); the entry starts the launch locale's
  download and `AppLocaleProvider` shows a locale only once its messages have
  loaded. A screen that reads a locale other than the app's calls
  `useCatalogLoaded` first. A new locale needs its line in both
  `message-catalogs` files, and typecheck names it.
- Load a split web file with `loadChunk` (`src/platform/load-chunk.ts`), which
  retries a failed download.
- `assets/` holds the icons, splash and `assets/fonts/Sculpin.ttf`. Sculpin is a
  variable font whose default weight is 300: pin `fontVariationSettings` to
  the weight a style uses (`src/theme.ts`), or native text renders lighter than
  the design. The web bundle loads the face before the first screen.
- `public/` is the PWA shell for the web export (see
  [web app and Android download](web-app-and-android-page.md)).
- `modules/trusted-web-activity/` is a local Expo module in Kotlin (Android
  Browser Helper): TWA provider detection, launch and release for the sign-in
  page; other platforms get an unsupported stub.
- `modules/install-source/` is a local Expo module in Kotlin that reads which
  app installed this one (`getInstallSourceInfo`, `getInstallerPackageName`
  below API 30); other platforms and builds without it read `null`.
- `plugins/android-asset-statements.cjs` writes the Android
  `asset_statements` resource, the app's half of the Digital Asset Links
  association used by TWA verification and the site's
  `getInstalledRelatedApps()`. `app.json` lists it with the Expo plugins
  (router, localization, splash, font, build-properties with Android min SDK
  28, status bar, image picker).
- `app.config.ts` derives the dynamic config from `app.json`: version code,
  updates URL, update code signing, and the preview App Link filter. It
  imports no local modules, because Expo transpiles only that file; release
  scripts import from it instead.
- `scripts/release/` is the APK release tooling (`deskohub-mobile-release` skill);
  `code-signing/` holds the committed update certificate
  (`deskohub-mobile-release` skill, `references/ota-updates.md`).

## Shared packages

The app's workspace dependencies are `@deskohub/brand-motion`, `brand-tokens`,
`i18n`, `phone-number`, `reservation`, `standard-schema`, `test-email` and
`workspace-customer-api`. Before adding another, check it runs without Node or
Next: the app bundles for Hermes and the browser.

- The root `biome.json` override for `apps/deskohub-mobile/**` bans `next`,
  `next/**`, `@deskohub/next-effect` and `@deskohub/i18n/{next,action,request-locale}`
  through `style/noRestrictedImports`. The `@deskohub/i18n` root, `core`,
  `pathname`, `translatable`, `effect`, `currency` and `search-text` entries are allowed.
  `lint/import-ban.test.ts` pins banned and allowed specifiers; extend both
  when a new server-bound entry appears.
- Hermes lacks some `Intl` APIs: it has only `Collator`, `DateTimeFormat`,
  `NumberFormat` and `getCanonicalLocales`. `index.ts` installs the app's
  cardinal `Intl.PluralRules` (`src/i18n/plural-rules.ts`, held to ICU by
  its test) where the engine has none, so catalog plurals work on a device;
  a new locale needs its rule there, and typecheck names it. Ordinal plurals
  aren't bundled. `@deskohub/i18n/currency` falls back to the
  ISO code where `Intl.DisplayNames` is missing; `src/smoke/intl-smoke-cases.ts`
  asserts that on a device. `formatCurrencyAmount` can lose precision on
  Hermes for large decimal strings. Add a smoke case when a shared module
  starts using a newer `Intl` or language API.
- Shared contract and domain code belongs in a package
  (`packages/workspace-customer-api`, `packages/reservation`); never import
  from `apps/deskohub-workspace`.

## Checks

Run from the repository root:

```bash
bun turbo lint typecheck test build:web --filter=deskohub-mobile
```

Mobile CI (`.github/workflows/mobile-ci.yml`) runs the same command on pull
requests and `main` pushes that touch the app, the shared packages in its
`paths` list, or root config. Add a package to that list when the app starts
depending on it. It is
path-filtered and not required, so Workspace validation also runs the
app's tests ([testing and CI](../../deskohub-repository/references/testing-and-ci.md#ci)).
CI builds no native app; the release workflow's PR dry run builds the APK.

- Tests are colocated `*.test.ts(x)` files run by `bun test --isolate`; `bunfig.toml`
  preloads `src/testing/native-modules.preload.ts`, which replaces
  `react-native` and the Expo modules with Bun module mocks. Add a mock there
  when a new native module enters a tested import graph. File isolation
  keeps module overrides local to each test file. Run targeted tests with
  `bun run test ./path/to/file.test.ts` to use the same isolation as CI.
  Keep stand-ins that several test files use in `src/testing/`
  (`posthog-stand-in.ts`). Component tests either inspect the
  element tree (`src/ui/testing/element-tree.ts`) or render into happy-dom
  with `clientRoot()` (`src/testing/client-root.ts`). A rendered component
  that talks to the fake auth server needs `clientRoot({ keepFetch: true })`:
  happy-dom's fetch drops the Cookie header.
- `app.config.test.ts` pins the version code, both update-signing shapes, the
  `eas.json` profiles and the preview App Link filter;
  `plugins/android-asset-statements.test.ts` pins the asset statements;
  `scripts/release/*.test.ts` pin the release tooling and workflow.
- Behavior on a device (Hermes, native modules, App Links, Custom Tabs) needs a
  dev client on the emulator: [development build and emulator](dev-build-and-emulator.md).
