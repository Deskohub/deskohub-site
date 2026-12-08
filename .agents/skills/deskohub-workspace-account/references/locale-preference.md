# Saved language preference

The saved language is the nullable Better Auth user field `locale`
(`auth.user.locale`, `input: false`). Its CHECK allows the registry's
supported locales (`packages/i18n/src/locale-registry.ts`); the migration that
adds a locale widens it, most recently
`db/migrations/20261109162017_supported_locales_de_uk_sk`. It's both the
email language and the signed-in site locale. NULL means no preference:
accounts that predate the field have none until their next sign-in. Never
backfill or invent a default.

## Writes

Write code lives in `features/account/backend/customer-locale-preference.ts`
and the hooks in `auth-server.ts`.

- The `user.create.before` hook puts the sign-in locale (else the site
  default) into the user insert, so no new account lacks one.
- Every session creation captures the sign-in locale with an update that only
  matches a NULL locale, so sign-in never overwrites a saved preference. A
  capture failure logs `account-locale-preference.capture-failed` and never
  blocks login.
- The sign-in locale is the callback URL's locale segment, else the app's
  `x-deskohub-locale` header (`customerSignInLocaleHeader`). `/app/` paths
  carry no locale, so the app sends the header on the two requests that can
  create its account: `POST /sign-in/email-otp` and `GET /magic-link/verify`.
  `appSignInLocale` (`native-sign-in.ts`) reads it only on those paths. The
  auth guard refuses any other value than a supported locale with 400
  `INVALID_LOCALE` before it claims the code or link, so a corrected retry
  still works. Never accept the locale as a body or query field: Better Auth
  rejects a `locale` user field on code sign-up after it consumes the code,
  and drops unknown verify query keys.
- The profile language control and the header switcher share `switchLocale`
  (`features/account/switch-locale.ts`); callers pass the
  `updateLocalePreference` Server Action as `save`. It saves under the account
  lock with the deletion-marker recheck, then navigates to the current URL in
  the new locale with a document navigation, even when the save fails.
- The app saves it with the customer API's `PUT /account/locale`
  (`updateLocale`), through `CustomerLocalePreference`: the same
  `saveAccountLocalePreference` section, over sections that read the
  request's authentication (`CustomerAccountSections.ForProvidedAuthentication`).
  It writes no cookie and navigates nowhere; the app applies the language
  itself.
- The action writes no cookie. Next treats a cookie write in a Server Action
  as a revalidation: the save's response re-renders the referring page under
  its old locale, and the client applies it while the document navigation
  leaves the page. Production flashed the error page in that window, and
  previews refetched the old URL into the proxy's locale redirect in a loop.
  The proxy moves the locale cookie on the navigated page's response.
- The profile control shows the page locale. An account without a preference
  gets one when it picks a language or at its next sign-in.

## Reads

- `resolveWorkspaceLocale` (`features/i18n/locale-resolution.ts`) is the only
  locale chain: saved preference, then URL path, cookie, Accept-Language,
  default.
- The proxy applies it to page requests and redirects a mismatching URL.
  Server Actions apply it to the referring page (`features/i18n/server/action-locale.ts`).
  Rendering trusts the URL segment the proxy normalized.
- The preference comes only from the authoritative `CustomerAuthentication`
  read (Better Auth `getSession` with `disableRefresh`) as
  `CustomerAccountSession.localePreference`. `findSavedLocalePreference`
  (`features/account/backend/saved-locale-preference.ts`) takes it from that
  session, so a deletion-pending account keeps its preference. Never read the
  `locale` column yourself on a request path.
- `loadAccountState` keeps the session's preference as the
  `localePreference` session setting; the customer API answers it as
  `locale` on every signed-in account state, null when there is none.
- Every failure resolves to no preference, so the guest chain serves the page.
  Only an unavailable session read logs `account.locale-preference.read`.
- `savedLocalePreference`
  (`features/account/server/saved-locale-preference.server.ts`) reads it where
  `WORKSPACE_ACCOUNT_TRANSPORT` places it: locally, or on workspace-api through
  `Account.savedLocalePreference`, which answers from the session the RPC
  caller context already resolved, with the same rules: a pending deletion
  and a review account keep the preference. A request without a session
  cookie makes no call. A failed or late backend call (3 s outside previews)
  also logs `account.locale-preference.read` and answers no preference. The
  continuation check below stays in the website.
- `pageLocalePreference`
  (`features/i18n/server/page-locale-preference.server.ts`) combines that read
  with the continuation check below into one Effect. The proxy and the action
  locale each run it once at their runtime edge.
- The proxy reads the preference only for GET/HEAD non-prefetch requests that
  pass Better Auth's `getSessionCookie` presence check, so guests never load the
  reader or touch the database. A reader that fails to load counts as no
  preference.
- With cookie caching off and `advanced.database.joins` on, one query loads the
  session, its user, and the locale.
- Under the local transport, a stale session cookie makes Better Auth expire
  the cookie inside the proxy, so that one response doesn't refresh the locale
  cookie. This is accepted; don't add a mitigation.
- The proxy exchanges a reservation capability in its issuance locale before
  any preference redirect.

## Locale-bound continuations

Some URLs keep their issued locale, but only when they verify:

- the Pay page with a Pay state;
- the cowork, meeting-room, and office restoration pages with a Pay state of
  their kind;
- the invoice page with its order's access token;
- the Entry pack checkout with an order owned by the active, verified buyer.

Rules:

- For signed links, take the first raw parameter value as the page reads it.
  Keep whitespace and treat an empty value as absent. A Pay state must match
  the page's locale and pass signature and expiry checks. The invoice access
  token must pass signature, order, and locale checks, and has no expiry.
- Entry pack checkout takes exactly one `order` value, which must parse as an
  order ID. The owned pass-purchase order must carry the URL locale. With
  checkout off, only that buyer can reach private status through the checkout
  URL, and the redirect uses the order's locale. Checkout responses with an
  `order` parameter use `private, no-store` and keep same-origin referrers so
  the Server Action can verify the continuation. Entry pack Pay and repricing
  also verify the order from the submitted input before validation. This
  preserves the issued locale when Details opens Pay in place and the document
  omits the referrer. Unverified input follows the regular action locale chain.
- Any verifier failure (failed lazy import, typed failure, or defect) applies
  the preference and logs `i18n.locale-bound-continuation.verify-failed` once,
  without the token. `preferenceApplyingTo` handles this inside its Effect.
- `findLocaleBoundContinuation` (`features/checkout/locale-bound-continuation.ts`)
  matches the URL shape without secrets. `continuesInIssuedLocale`
  (`features/checkout/backend/locale-bound-continuation.server.ts`) verifies it
  with `PayState.open` given the page (locale and reservation kind), as the
  pages open it, or
  with `openReservationAccessToken` or `readOwnedEntryPackOrderLocale`.
  `pageLocalePreference` loads the verifier
  lazily, and only when the preference would move a candidate URL.
- The Pay state fixes the language of the accepted terms, operating rules, and
  frozen accounting snapshot (the invoice language). The invoice page issues
  the invoice in the reservation's locale.
- Every other URL, including an invalid, expired, wrong-kind, or wrong-locale
  continuation, follows the preference. Server Actions apply the same rule to
  their referring page. Pages sent without a referrer (the private reservation
  pages) have no page to check, so their actions follow the preference.
  Checkout and invoice actions still validate the locale in their input.

## Email language

- Emails follow the customer's language, but a link whose target validates a
  locale is issued in the target's locale. The paid-reservation email's
  invoice link and token use the reservation's locale; its access link uses
  the email locale, because only its token and URL must agree.
- Magic-link emails read `auth.user.locale` by recipient email. An existing
  account whose preference can't be read gets no email
  (`account.magic-link.locale.read-failed`) rather than a wrong-language link.
- Reservation emails (`CustomerEmailLocaleService`) read it through the Dotypos
  customer link, and fall back to the reservation or request locale when the
  account has no preference.
