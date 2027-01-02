# Better Auth configuration

## Where things live

| Concern | Location |
| --- | --- |
| Connectionless options shared by schema generation and runtime | `features/account/backend/auth/auth-options.ts` |
| Runtime instance, hooks, plugins, delivery wiring | `features/account/backend/auth/auth-server.ts` |
| Server singleton and its hook capabilities | `features/account/server/auth.server.ts` |
| Hook capability test adapters | `features/account/backend/auth/auth-hook-services.test-utils.ts` |
| Browser client (the only allowed `better-auth/client` import) | `features/account/auth.client.ts` |
| Host allowlist, secrets parsing | `features/account/backend/auth/auth-hosts.ts`, `auth-secrets.ts` |
| Drizzle auth schema and its test | `db/schema/auth.ts`, `db/schema/auth.test.ts` |
| node-postgres facade over the shared pool | `db/auth-database-client.ts` |
| Expired-row cleanup | `features/account/backend/auth/auth-cleanup.service.ts`, `apps/deskohub-workspace-api/src/auth-cleanup-route.ts` |
| OAuth server for customers' AI agents | [customer agent OAuth](customer-agent-oauth.md) |

## Google sign-in

Configure a Google web OAuth client for the exact public origin. Register
`https://workspace.deskohub.cz/api/auth/callback/google` for production.
Supply `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` together to the runtime
serving Better Auth. Production signs in on Cloud Run, so production Vercel needs
neither; previews use the Workspace project's Preview environment. For Cloud Run, bind `workspace-google-client-secret` in Secret Manager
and set the production deployment variables `GCP_PRODUCTION_GOOGLE_CLIENT_SECRET_VERSION`
and `GOOGLE_CLIENT_ID` together. The production release requires both, so
leaving one out stops it. To turn Google off in production, mark both `absent`,
with the reason, in `productionBackendSettings`
(`packages/workspace-infrastructure/src/config/production-backend-settings.ts`)
and remove both from `scripts/production-stack-config.ts`. Elsewhere, omit both
to disable Google. Keep production credentials out of preview and local builds. Use a separate client and synthetic accounts
when testing outside production.

The website and app discover availability through `GET /api/auth/google/status`.
Only show the ordinary secondary Button when enabled. The browser starts
`POST /api/auth/sign-in/social` with Google and same-origin return destinations.
Both the website and the app web bundle include that POST in BotID protection.
The native app uses the browser handoff. MCP consent and CLI website handoffs
keep their existing authorization steps.

A verified address alone does not establish that Google still controls an
external mailbox. For new logins and automatic linking, require a Google-issued
address or a matching hosted domain. See [Google's guidance on authoritative
addresses](https://developers.google.com/identity/gsi/web/guides/verify-google-id-token).
Keep the provider subject for subsequent sign-in. Never retain Google tokens
or use the Google profile to overwrite the customer's Workspace profile.

## Hook capabilities

- `makeWorkspaceAuth` stays synchronous, so `auth.server.ts` builds the
  singleton at module load and fails closed on bad configuration. Its hooks
  read capabilities from Context, never from config callbacks:
  `WorkspaceAuthHookServices` lists them, and each hook that needs them
  provides `config.services` inside its own `runWorkspaceEffect`. Add a
  capability to that union and to the Layer in `auth.server.ts`; capture no
  context and start no runtime or nested run.
- The release gates in `services` are `SignInCodeReleaseGateForRun` and
  `PasskeyReleaseGateForRun` (`account-release-gates-run.ts`, built with
  `releaseGateForRun`), decided once per hook run. Never use the eager
  `Live` there: merged into `services`, it builds the flag
  provider for every hook, so a provider that can't be built (a rejected
  module import) rejects passkey sign-in, which reads no flag, and the
  sign-in email, which should fall back to link-only. Built on first read,
  that failure reaches only the gate's read, and a read that fails beyond
  the gate's own policy counts as closed. Pages keep the request gate in `account-release-gates.server.ts`.
- The deletion hook alone provides `config.accountDeletion`, so the
  Dotypos, avatar, and record capabilities a deletion needs aren't built for
  every auth request. `sendMagicLink` and `clientMetadataTransport` stay
  explicit config.
- Workspace records the hooks write without a domain service of their own
  (the durable account, the captured locale, unconsented administration
  tokens) go through `LoginLifecycleRecords`, so a test store without a
  Workspace database can replace them.
- Tests build `services` with `postgresAuthHookServices` (real capabilities on
  the disposable database) or `memoryAuthHookServices` (no Workspace
  records), overriding single operations and flag evaluations. Files that
  mock `@/instrumentation` import these helpers only after the mock, as
  `auth-handler.test-utils.ts` does: they load the Workspace runner.

## Persistence

- Feed Better Auth from the singleton `workspaceDatabasePool` through the
  node-postgres Drizzle facade (`makeAuthDatabase`) and the
  `@better-auth/drizzle-adapter/relations-v2` adapter with
  `schemaName: "auth"`. The app's Effect Drizzle client returns Effects, which
  the adapter can't await, so never pass it to Better Auth. Never create,
  attach, or close a second pool.
- `auth-options.ts` is the single source of table-shaping choices: database
  `rate_limit` storage, the `deletionRequestedAt` and `locale` user fields,
  session settings, and `advanced.database.joins`. When you add a user field
  there, update `db/schema/auth.ts` and `db/schema/auth.test.ts` in the same
  change.
- Generate the auth tables and `customer_accounts` with Drizzle tooling
  from the checked-in schema; never hand-edit snapshots. Better Auth's own
  `migrate` command doesn't apply to this setup. Follow the migration process
  in the `deskohub-workspace-operations` skill.
- Keep `timestamptz` columns (Better Auth decodes them as `Date`) and the
  cleanup indexes on `session.expires_at`, `verification.expires_at`, and
  `rate_limit.last_request`.

## Security settings

Keep these settings unless a reviewed decision changes them:

- Sessions are stored in the database with a 30-day rolling lifetime, at most
  daily refresh, and 10-minute freshness for destructive actions. Keep cookie
  caching disabled so logout, deletion, and revocation take effect on the next
  request.
- Magic links expire after 10 minutes, are consumed atomically on first use,
  and store only a hash. Both magic-link paths allow five requests per client
  IP per 10 minutes. Database rate limiting is on in every environment because
  in-memory counters don't hold across serverless instances.
- Only `/get-session` and the exact OAuth authorization-server and protected-resource discovery paths bypass database rate limiting. Better Auth normalizes paths under `/api/auth` and runs the limiter before discovery plugins. Keep sign-in, passkey, handoff and OAuth token operations limited.
- The website gateway answers anonymous `GET /api/auth/get-session` with JSON `null` after the preview origin check. The route applies `private, no-store` to every answer. Any Authorization header or possible Better Auth session token or session data cookie goes through the normal handler, including secure prefixes, chunks and the Expo client's Cookie header. This shortcut never authenticates anyone.
- The client IP comes only from `x-vercel-forwarded-for`.
  `trustedProxyHeaders`, `disableCSRFCheck`, `disableOriginCheck`, and
  cross-subdomain cookies stay off. Cookies are host-only, `SameSite=Lax`.
- `baseURL` is the dynamic `allowedHosts` form built by `auth-hosts.ts`: the
  canonical customer-facing host, the exact Vercel project, deployment, and
  branch hosts, and `localhost:3000` in development. Wildcards fail closed.
  Don't trust arbitrary request hosts or add a fallback host.
- Password sign-in exists only for app-directory review logins, the
  `REVIEW_ACCOUNT_CREDENTIALS` allowlist (`review-account-credentials.ts`:
  JSON `[{ email, password }]`, lowercase `@deskohub.test` emails, passwords
  of 16 to 128 characters; validation errors never echo values). Sign-up is
  off, and `disabledPasswordPaths` in `auth-server.ts` blocks every reset,
  set, verify, change-password, change-email, list-accounts, and
  unlink-account route; Better Auth matches `disabledPaths` literally against
  the request path, so the guard also refuses `/reset-password/:token`. The
  `/sign-in/email` guard runs BotID, answers any address outside the
  allowlist, or any password but the configured one (constant-time), with
  Better Auth's own `INVALID_EMAIL_OR_PASSWORD` 401 before any lookup, and
  provisions an allowlisted login under the address's
  `WorkspaceLockSections.signInEmail` section (`review-account-sign-in.ts`): a new login gets
  `ReviewAccounts.register(id)`, then `createUser` with that id, then a
  credential row shaped like Better Auth's `setPassword`; an existing review
  login gets a missing credential back or a rehash when the configured
  password changed (only the configured password triggers it, so an old
  deployment can't rehash over a rotation); an existing customer login is
  refused with the fixed
  `account.review-login.customer-login` code and the same 401. Better Auth's
  handler then checks the password. The `after` hook drops the response's
  `redirect` so the page navigates itself, as after a code. The per-IP limit
  is ten requests per 10 minutes. `/sign-in/magic-link` answers an
  allowlisted address with `{ status: true, method: "password" }` from the
  `before` hook, which ends the request: no link, code, verification row, or
  email. Passkey registration is refused for review accounts. Rotation
  residual: a deployment still configured with the old value, including an
  older deployment's own URL, accepts the old password and rehashes it back;
  review logins hold no customer data, and older deployment URLs rely on
  Vercel Deployment Protection.
- Sign-in codes (`login_email_code`): the stock `emailOTP` plugin stores a
  hashed six-digit code that lives as long as the link (600 s) and burns after
  five wrong attempts. `/sign-in/magic-link` stays the only send path: its
  `before` hook evaluates the flag once, fail closed, and overwrites
  `metadata.signInCode` (Better Auth deep-merges the hook context, so the
  browser's `metadata.locale` survives); `sendMagicLink` then, under a per-address Postgres
  advisory lock (`WorkspaceLockSections.signInEmail`), deletes the email's older code, calls
  server-only `auth.api.createVerificationOTP`, and writes the email's claim
  row (keyed by the link token's digest) and a binding row (keyed by a digest
  of address and code) that leads to it, and replaces the address's
  current-claim row (keyed by a digest of the address) with one naming this
  claim; the code goes in the same email and the `after` hook returns
  `{ status, signInCode }`. One email is one sign-in: the link takes the claim
  in the `before` hook, before Better Auth consumes it, and the code takes it
  in `session.create.before`, after Better Auth accepts it. The claim is a
  conditional update, so only one of them wins; a losing link is deleted and
  fails as `INVALID_TOKEN`, a losing code fails as `INVALID_OTP`. A code also
  fails as `INVALID_OTP` unless its claim is the current one. Deleting the
  older OTP row isn't enough on its own: on a wrong guess Better Auth consumes
  the code and writes it back outside the lock, which can restore a replaced
  code. Its verify reads only the newest code row and deletes the rest, so
  `verification.create.before` dates a written-back code at its issue
  (`expiresAt` minus `expiresIn`). A late write-back of an older code then
  can't displace the newer one. The known residual: clock skew between
  instances wider than the gap between two emails can still let the older
  code displace the newer one. That fails safe, with no session from either
  code, and a new email restores sign-in; a test pins it. Older links keep their claims and still sign in once. A link without
  a claim row (sent while codes were off) signs in as before. Claim storage failures fail the request; never swallow them,
  since a swallowed link revocation lets both halves sign in. Every other
  email-OTP path is in `disabledPaths`. Code sign-in accepts only `email`, `otp`, and
  `callbackURL`, seeds a new account's locale from that callback, is always
  BotID-checked, and allows ten requests per IP per 10 minutes. Every sign-in
  email send is BotID-checked, matching the client `protect` list. While the
  flag is on, sends are also capped at five per address per rolling
  hour (`SIGN_IN_EMAIL_LIMIT_REACHED`, 429), one verification row per send
  keyed by a digest of the address. `reserveSignInEmail` also answers when
  the address takes its next email (now while under the limit, else the
  expiry that brings it back under), a snapshot; the `before` hook writes it
  into the metadata, and both the send answer (`nextSignInEmailAt`, only
  while codes are on) and the 429 body carry it as the ISO instant of
  `NextSignInEmailAt` (`@deskohub/workspace-customer-api/sign-in-email`, which
  also holds the client's 60-second resend cooldown and countdown atom for
  the site and the app). Logic: `sign-in-code.ts`.
- Native app sign-in (`native-sign-in.ts`, plugin `native-sign-in`, before
  `expo()`). A `/sign-in/magic-link` whose callback is exactly
  `/app/auth/callback`, with no new-user or error callback, emails the App
  Link `<origin>/app/auth/callback?token=…`; every other callback keeps the
  verification URL. A `/magic-link/verify` without any callback answers a
  failure as 400 JSON (`{ code }`, no Location) instead of Better Auth's
  redirect; success is JSON plus the session cookie. Over HTTP, that
  token-only verify refuses an account switch: a session of another account
  (any session when the link would create one) gets 403
  `ACCOUNT_SWITCH_REFUSED` from the auth guard's
  `refuseMagicLinkAccountSwitch`, before the sign-in claim and Better
  Auth's consume, so the link survives.
  Links with a callback keep the redirect sign-in. The handoff moves a
  browser sign-in into the app: `POST /native-handoff/mint` (fresh session
  via `freshSessionMiddleware`, body `code_challenge`, `code_challenge_method`
  `S256`, `state`, `return_uri`) stores a three-minute verification row bound
  to the challenge, the return URI and the minting session, and answers
  `{ url: return_uri?code&state }`. Return URIs are exactly
  `deskohub://auth/callback`, the customer-facing `/app/auth/callback`, and
  the request host's `/app/auth/callback`. `POST /native-handoff/exchange`
  (`code`, `code_verifier`, `return_uri`) checks the return URI and S256
  verifier before `consumeVerificationValue`, so a wrong verifier doesn't
  burn the code, requires the minting session to still exist, and creates a
  new session that keeps the minting session's `createdAt`, so a handoff never
  makes a stale sign-in fresh. Every refusal is 400 `INVALID_HANDOFF_CODE`
  and logs `account.native-handoff.rejected` with a fixed reason. Neither
  endpoint is BotID-screened: minting needs a fresh session, and a code is
  useless without the verifier only the app holds. Both allow ten requests
  per IP per 10 minutes and answer `no-store`.
  Sign-in attempts (`sign-in-attempt.ts`, plugin `sign-in-attempt`) let the
  `/app/` page learn that its email's link signed in elsewhere. The
  `/sign-in/magic-link` guard writes `metadata.signInAttempt` on every send:
  a 43-character random secret when the body gets the App Link
  (`sendsNativeAppLink`, the same rule as `nativeAppLinkFor`), else `false`,
  so a client value never survives. The send stores
  `sign-in-attempt-link-<digest(token)>` holding the attempt's digest for the
  link's lifetime (a failed write is logged, the email still goes out), and
  the response returns `signInAttempt` beside `signInCode`. An after hook on
  `/magic-link/verify` that created a session (HTTP or `auth.api`) turns the
  link's row into `sign-in-attempt-completed-<attempt digest>`, again for the
  link's lifetime; refused, expired, or used links and code sign-ins mark
  nothing. `POST /sign-in-attempt/status` (`{ attempts }`, 1–5 strings of
  1–128 characters) answers `{ completed }`, true when any listed attempt is
  completed; unknown or expired attempts answer `false`. It needs no session,
  is not BotID-screened (the secret grants only that bit), answers
  `no-store`, and allows 30 requests per IP per minute.
- The browser side is `features/account/auth-return.ts`. It sends
  `metadata: { locale }`, shows the code step when the response's `signInCode`
  is `true`, and signs in through `signIn.emailOtp` with only the email, code,
  and the callback URL it sent the link with. It maps 429
  `SIGN_IN_EMAIL_LIMIT_REACHED` to the per-address limit, any other 429 to the
  rate limit, and `INVALID_OTP`, `OTP_EXPIRED`, and `TOO_MANY_ATTEMPTS` to
  code rejections. `BOT_DETECTED` (403) maps to `automated`, which tells the
  customer to continue in their own browser. Everything else, including 503,
  is a generic failure.
- `nextCookies()` must stay the last plugin; it forwards Server Action
  `Set-Cookie` headers.
- Better Auth's logger is disabled. `onAPIError` logs only the fixed
  `account.auth.handler` code for 5xx failures and replaces the error with a
  generic 500.
- Server-side `auth.api` calls bypass the rate limiter and `disabledPaths`.
  Send browser sign-in through the mounted endpoint, not a custom Server
  Action. A direct call made inside a request, such as
  `createVerificationOTP`, needs the request (`request`, `asResponse: false`)
  to resolve the dynamic base URL.

## PII minimization

- The `session.create.before` database hook stores `ipAddress` and
  `userAgent` as `null`. Keep IP detection enabled: the rate limiter needs it,
  and `disableIpTracking` would also disable rate limiting.
- Don't pass a name or image to Better Auth, so `auth.user.name` stays the
  empty string. Never fill `auth.user.image`; avatars live in Cloudinary.
- `auth.account` holds only review logins' credential rows (a scrypt hash on
  a synthetic `.test` login): the magic-link flow creates no account rows, and
  OAuth sign-in providers and social providers stay disabled. The
  OAuth server for AI agents is a separate concern: its client, consent, and
  token tables are covered in [customer agent OAuth](customer-agent-oauth.md).
- What remains in Neon is the login email, the email inside each pending
  verification row, raw `IP|path` rate-limit keys, and `auth.passkey` rows
  (credential ID, public key, AAGUID, and the customer-written label). Sign-in code, claim, current-claim,
  binding, and per-email send rows store only hashed identifiers and values. A pending native
  handoff row has a hashed identifier but keeps the minting session's token
  (already stored in `auth.session`) until it is redeemed or the cleanup cron
  removes it. Better Auth has no
  native option to hash or encrypt these, so don't build a custom adapter or
  HMAC rate-limit storage to remove them.

## Cleanup cron

Better Auth only removes expired rows when a later request happens to touch
them. The daily `auth-cleanup` cron (scheduled by Cloud Scheduler in `schedule-contracts.ts`, authorized
by its Google-signed identity token) deletes expired sessions and verifications, rate-limit
rows older than the longest configured window, and expired agent access
tokens, refresh tokens, and client-assertion records, and clears agent
refresh replay copies whose reuse window has passed, using plain set-based
SQL. It also tombstones customer accounts whose login is gone and that are
more than a day old, and removes a bounded batch of the never-used logins
that unpaid gifts and failed staff grants or reassignments left (see [Durable customer
account](account-domain-and-routes.md)). The same job deletes replaced marketing consents past
their retention through `MarketingConsentLedger`. It only cleans its own deployment's database.

## Secrets and release

- `BETTER_AUTH_SECRETS` is the versioned secret list: the first key signs new
  data and older keys still verify. Production env validation requires it,
  and auth bootstrap throws on an invalid value. Configure it per
  environment, and never derive a secret from a public deployment
  identifier. Give Preview a secret distinct from Production so session
  material copied into a preview branch can't pass as a production session.
- Pin `better-auth` and every `@better-auth/*` package to the same exact
  version, and treat published Better Auth advisories as patch triggers.
- Add only environment-scoped auth secrets and mail settings to the existing
  Vercel, Neon, Resend, and cron paths.
- Release additively: stage the build, migrate the branch, then promote. Roll
  back code without reversing account data.

## Test helpers

Better Auth's `testUtils` plugin can create users and sessions for focused
integration tests through a separate test-only auth instance. Never add it to
the runtime configuration. It doesn't replace the exact-preview magic-link
lifecycle in [magic-link delivery and account E2E](magic-link-delivery-and-e2e.md).
