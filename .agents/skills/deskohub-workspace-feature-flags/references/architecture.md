# Workspace feature-flag architecture

PostHog is the source of truth for flag keys, variants, and payload types. Workspace commits its generated contract (`packages/workspace-domain/src/features/feature-flags/generated/contract.ts`) and a definitions snapshot (`packages/workspace-domain/src/features/feature-flags/generated/flag-snapshot.ts`), so builds don't need the management API or its credential. Builds never regenerate the contract; a Vercel build only refreshes the snapshot (see below).

## Sync the contract

After you change flags in PostHog, run:

```bash
bun turbo run feature-flags:sync --filter=deskohub-workspace
```

The sync writes the contract when it changed and the snapshot every time. The task needs `POSTHOG_API_KEY`, `POSTHOG_API_HOST`, and `POSTHOG_PROJECT_ID`; supply them explicitly. `bun scripts/sync-posthog-feature-flags.ts --cli` reads definitions through `posthog-cli` instead and needs only `POSTHOG_PROJECT_ID`. The CLI path refuses to run unless the CLI points at project `204184`, named `Deskohub Workspace`. Don't gate the sync on any flag's rollout state; a flag's activation is PostHog data, not a contract precondition. Generation writes definitions and payload shapes, never live payload values.

## Definitions snapshot

`generated/flag-snapshot.ts` records, for every contract key, the constant value `getConstantEnabledValue` gave it (`null` when it depends on the request) and `generatedAt`, the instant the definitions were read. Never edit it by hand.

- `feature-flags:snapshot` (`sync-posthog-feature-flags.ts --build`) runs before `build:compile`. On Vercel it rewrites the snapshot for the committed contract's keys from live definitions, so a deployment's snapshot is as old as the deployment. Outside Vercel it does nothing, so local builds don't dirty the checkout. A missing key or a failed list keeps the committed snapshot with a warning; the build never fails on it.
- The backend image gets the same snapshot. The refresh logs it, `production-build.ts` reads it from that deployment's stored build log (`vercel inspect --logs`; the live output of `vercel deploy` can lose lines), and the `gcp-stage` job of `deploy-workspace-production.yml` writes it into the image's build context with `sync-posthog-feature-flags.ts --release`. So GitHub needs no PostHog key, a release reads the definitions once, and both sides start from the same answers. The snapshot comes from definitions alone, never from overrides. When the website build couldn't read PostHog, or its log can't be read within a minute, the backend release goes ahead with the committed snapshot and shows a GitHub warning with its read time and expiry; run the workflow again from `main` once PostHog answers. It doesn't fail, because a release may be urgent and the runtime ignores a snapshot past its age limit. Until then, a feature switched off in PostHog after the snapshot was read can still open, for up to 7 days, when a process starts during an outage. That holds for every snapshot, the website's included. A website build during an outage without a snapshot within its age limit already fails on its own, before the backend is staged.
- The backend preview pilot and local images carry the committed snapshot.
- The runtime uses the snapshot only while it's at most 7 days old (`featureFlagSnapshotMaxAge` in `backend/feature-flag-classification.ts`), and not when it's dated more than a few minutes in the future. A deployment older than that loses the fallback, because flags may have changed since; it then behaves as if no snapshot existed. This also holds when nothing is released for 7 days: a backend process that then starts while PostHog is unreachable keeps every flag closed until PostHog answers. Starting the production workflow from `main` renews the snapshot without a code change.

## Runtime evaluation

`WorkspaceFeatureFlagService.Default` (`features/feature-flags/backend/workspace-feature-flag.service.ts`) first classifies each flag from its live management definition (`backend/feature-flag-evaluation-mode.server.ts`, cached with the `publicContent` profile):

- Constant off: inactive flags, and active flags without experience continuity that have at least one release group and roll every group out to 0%.
- Constant on: active flags with an unconditional 100% group (no properties, no group aggregation), unless the flag uses experience continuity, flag-level group aggregation, or variants. With `early_exit`, every earlier group must also roll out to 100%. An unset rollout counts as 100%.
- Request-dependent: everything else.

`makeFeatureFlagClassifier` (`backend/feature-flag-classification.ts`) picks the source of the constants on each refresh of the shared classification:

1. `live` comes from a successful PostHog definition list, either directly or through the production website's regional cache within the same refresh window. The process remembers the constants.
2. `last-known`: when the list fails, the last live classification this process received, however old; the instance's lifetime bounds it. The failure logs one warning per refresh, not per request. This memory is best-effort per loaded module and instance: cold starts, prerender workers and separate bundles start without it.
3. `snapshot`: when the process never got a live answer, the generated snapshot while it's within its age limit.
4. `none`: otherwise only the overrides are constant, and every other flag is request-dependent. A stale or missing snapshot logs one warning per process.

Overrides win over every source. Without management configuration, only overrides are constant. On the website the in-process Next cache applies `publicContent` and retries a failed refresh on the next revalidation. List failures log `failureCode` and `httpStatus` through `postHogFeatureFlagFailureLogFields`. PostHog's private API limits apply per personal API key.

On a local miss, `backend/global-flag-cache.server.ts` lets production website instances share a confirmed list through Vercel Runtime Cache within the same region, deployment, PostHog host and project. Store only the time the lookup began and a boolean for every generated contract key. Skip the entire write if any key is missing or needs a visitor or account decision. Keep fingerprints, payloads, overrides, last-known values and generated snapshots out of regional storage.

The original 60-second refresh window includes the list request. A hit shortens Next's revalidation time to the remaining whole seconds and never rewrites the entry. Reject future, expired, malformed or incomplete entries. Bound each cache wait to 75 ms and use the normal PostHog read and fallback if the cache cannot answer. Concurrent cold misses can still list independently. Regional reads and writes can incur Vercel charges. Previews, containers and live-only checks such as `readLiveWorkspaceFeatureFlagConstantValue` bypass this cache.

Use `SharedSnapshotFeatureFlags` with `constantValue` inside the cached public release and price list. For a complete global list, whether read directly or reused from the region, this caps the enclosing Next cache at the original refresh deadline. Its explicit profile would otherwise restart the minute. With less than one whole second left the layer asks for a fresh classification keyed by the expiring read, because zero revalidation would exclude the result from the static shell. Mixed or targeted lists, fallbacks and previews keep their existing Next profiles.

The cap applies through the constancy check used by `constantValue` and `decision`. Use `constantValue` for a shared snapshot so no request lookup can run. `isEnabled` and `evaluateFlags` do not set an outer deadline. Keep request decisions on `WorkspaceFeatureFlagService.Default` and live checks on the direct reader.

`getConstantEnabledValue` in `packages/analytics-posthog/src/feature-flags/definitions.ts` holds these rules.

`isEnabled` returns a constant directly. Otherwise it asks the request evaluator, even when classification failed. `decision` serves output that can be stored. It also uses the request evaluator for known per-visitor flags, but fails before reading the request when the classification source is `none`. `constantValue` returns only a constant as an `Option`, never reads the request or calls the evaluation endpoint, and fails while the source is `none`. `loadGlobalRelease` treats that case as `undecided` so `GlobalReleaseGate` defers to the request. The locale layout's site description names the office only while `office_page` is `on`, so a missing classification leaves the office out without failing every route's metadata. An individual account decision can never establish constancy.

A build prerenders stored output with `decision`, so it fails on a gated page or shell only when the definition list fails and the process has neither a last-known classification nor a snapshot within its age limit. Next.js may report that prerender failure as an unstable `Date.now()` read; the `Release gate unavailable; the read fails` warning logged before it names the flag. At runtime the same failure fails a regeneration, so Next.js and Vercel keep serving the last good copy and retry.

### Account targeting and remote evaluation

For an account-only rollout, use one active server or all-runtime boolean flag with one 100% group containing only the person property `distinct_id exact` and the selected canonical `workspace-account:<accountId>` values. Leave experience continuity, extra conditions, variants, payloads, and experiments off. Keep the flag off while replacing a global 100% group and verify the saved conditions before activating it. Never write real account IDs to the repository, snapshot, logs, or test data.

Only a live definition can populate the server cache with SHA-256 fingerprints of these values. A snapshot contains `null` for that key. The last-known fallback retains only constants. Exact decisions require a verified account and both device and account analytics consent. Compare the current account locally on each production request. The anonymous subject, another account, or an unavailable consent check gets `false`. A global flag needs no identity, session or consent lookup.

`evaluateRequestFlags` answers a request for constants and supported account conditions without contacting `/flags`, even if an unrelated flag needs remote evaluation or the evaluation quota is exhausted. If any requested flag requires PostHog, it batches all remaining unresolved contract flags for this subject. Local values take precedence over the remote answer.

- The subject is a verified and consented account, a consented non-account visitor, or the fixed `deskohub-workspace:global-release` subject (with `sendFeatureFlagEvents: false`) before consent and for work that serves no visitor (`backend/subject.ts`).
- For a backend RPC call, `decideReleaseForCaller` picks the same subject from the caller context: the verified session's account when the device and the account's consent ledger both allow analytics, a consented signed-out visitor, else the fixed subject. The website reports the device's consent and visitor in the `x-deskohub-visitor-analytics` caller header; a caller without it counts as not consenting. The session and ledger are read only when a flag needs an account.
- The evaluation is shared per request and subject, keyed by the request's headers object: the headers a Server Action, route, or HttpApi boundary captured (`CurrentWorkspaceRequestHeaders`), else Next's request headers, which are one object per request. Server Components, Server Actions, route handlers, and Effect layers of one request share it without React `cache`. A run outside any request (no captured headers and a visitor its boundary resolved, such as a task) shares it per build of `WorkspaceFeatureFlagService.Default`.
- An incomplete classification (definitions unavailable) adds flags to that one evaluation for `isEnabled`; it never fans out per gate. `decision` never evaluates such a flag.
- A consented visitor's evaluation uses the SDK's `evaluateFlags` snapshot, so reading a flag still records its `$feature_flag_called` event, once per flag and visitor per client. The global subject records none.

Each isolate keeps the fixed global subject’s result in an Effect `Cache` keyed by subject ID and sorted flag set for 60 seconds for a complete evaluation, 15 seconds for a failed one or one PostHog left incomplete (the Node SDK turns failed, timed-out, or quota-limited evaluations into missing flags, not errors). Identified visitors never use it. Exact account conditions never enter this cache. Keep person and group properties out of the global subject.

### Remote evaluation only in production

Previews, E2E runs, local development and tests share production's PostHog project and its flag-request quota, so only the production deployment evaluates flags remotely. `readRemoteEvaluationPolicy` (`backend/remote-evaluation-policy.server.ts`) maps the validated `env.VERCEL_ENV` through `byStage` (`shared/deployment/deployment-stage.ts`): `production` is `allowed`; `preview`, `development` and a missing stage are `disabled`. Vercel sets `VERCEL_ENV` at build and runtime, and the env schema rejects a missing or unknown value, so production can't be classified as anything else. The test bootstrap defaults it to `development`, so tests never call PostHog. Don't add a second notion of environment or a switch that re-enables remote evaluation outside production.

Under `disabled`, nothing on the server calls PostHog's `/flags`: every flag that would have gone remote reads as `false`, so its gate stays closed, and each such flag is logged once per isolate with code `feature_flags.remote_evaluation_disabled`. Outside production a flag is therefore on only when its classification (live, last-known or snapshot) makes it constant on, or when `POSTHOG_FEATURE_FLAG_OVERRIDES` turns it on. Classification still lists definitions through the management REST API there; that isn't billed as a flag request. A missing override never fails a build. When an E2E case or a local workflow needs a flag that isn't constant on, give it an override (below), never remote evaluation.

The website enables posthog-js remote flags only in production with consent, a settled identity and a mounted flag subscriber. `browser-analytics-session.ts` disables the SDK flag requests again when the last subscriber leaves. Local overrides and event delivery work independently. The native and PWA SDK sets `disableRemoteFeatureFlags` at construction. Register any actual client flag consumers in `src/analytics/client-feature-flags.ts` first. The list is empty while all release decisions come from the server. Outside production, use overrides and local sample data.

Public pages use this one adaptive path. Cache request-independent provider reads, such as calendar or media data, at their own boundaries. Don't build a parallel global page or separate global and request service layers; when a flag becomes targeted, the same service reads the request subject and Next.js makes the route dynamic.

Keep the package Node service a thin typed wrapper around one lazily created SDK client. A key-value lookup doesn't need its own Context service, Layer, or ManagedRuntime.

## Deployment-scoped overrides

`POSTHOG_FEATURE_FLAG_OVERRIDES` is an optional server-only JSON object of flag keys to booleans. Use it only for isolated development or protected-preview validation, never for rollout management or to change PostHog's stored definitions. It is also the emergency override outside production: it wins over live, last-known and snapshot values. Production rejects overrides, so there the emergency path is to change the flag in PostHog, which wins as soon as the list answers, and redeploy, which refreshes the website's and the backend's snapshot. A redeploy while the list is failing keeps the committed snapshot, so it doesn't guarantee the change takes effect:

```env
POSTHOG_FEATURE_FLAG_OVERRIDES={"discount_codes":true}
```

Validation, in `features/feature-flags/feature-flag-overrides.schema.ts`:

- Malformed JSON and an invalid value for a contract key fail in every deployment.
- Values of keys outside the contract stay unvalidated. One Vercel Preview value serves every branch and may name a flag that a branch hasn't synced yet, so an unknown key must not fail a preview build.
- Production rejects any non-empty map.

Keep these schemas and their tests in the feature-flag module; `env.schema.ts` composes them. T3 Env's field dictionary drops cross-field Effect Struct checks, so the production check runs in the named final-schema composer `createEnvironmentSchema`. Keep a regression test on that integration path.

`resolveFeatureFlagOverrides` (`feature-flag-overrides.ts`) drops unknown keys and their values with a warning that names only the keys. Consumers read the resolved map from `postHogRuntimeConfig`, never the raw environment value. The map:

- applies once to the process-scoped Node client and also overrides constant classification;
- passes unchanged from the server layout to the consent-aware browser boundary, which replaces the complete override set after analytics initializes and clears persisted overrides when the map is absent;
- never comes from a request, cookie, header, URL, or visitor identity.

The API and its workers read the map from their own process environment, never from the website. An ordinary preview runs the backend inside the website process, so one Vercel value covers both. A preview website that calls a separate backend needs the same complete map on that backend: set `WORKSPACE_BACKEND_PREVIEW_FEATURE_FLAG_OVERRIDES` for the manual backend preview. That backend has no PostHog management settings, so only its map opens a flag: list every flag the preview needs, including those on for everyone in production. Without a map it refuses every gated action, whatever the website shows.

In the offline installed-preview simulation, supply the branch’s complete boolean map for the current flag contract to both service hosts as described in the [preview workflow](../../deskohub-workspace-e2e/references/preview-workflow.md). Bind it to the installed deployment. A service started without that input keeps its gates closed, even if an enclosing process has overrides. Run `preview-release-settings.test.ts` to compare the website’s build decisions with API and worker behavior before and after a push to one of two previews on the same initial commit.

### Turn a flag on for one PR

Add a Vercel Preview `POSTHOG_FEATURE_FLAG_OVERRIDES` value scoped to the PR's Git branch on the Workspace project, holding the complete map the branch needs (the shared Preview keys plus the PR's flag), and redeploy the branch. A branch-scoped value replaces the shared Preview value for that branch only. Never edit the shared Preview value for one PR: it serves every preview and E2E run. For local development, set the variable in the app's local env file.

Don't initialize analytics before consent just to apply an override. Type browser override clients against `PostHogFeatureFlagOverrides<Definitions>` instead of casting to a record.

## Rollout inspection

Read a flag's enabled status separately from its release conditions. A disabled flag can still show a condition such as `100% of all users`; that's what would apply if it were enabled, not evidence that it's active.
