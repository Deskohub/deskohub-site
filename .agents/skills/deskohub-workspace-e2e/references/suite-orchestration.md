# Workspace E2E suite orchestration

## Contents

- [Project graph](#project-graph)
- [Hosted-payment permit](#hosted-payment-permit)
- [Processes and browsers](#processes-and-browsers)
- [Fail-fast and cleanup](#fail-fast-and-cleanup)
- [Resuming a run](#resuming-a-run)
- [Date shards and the coordination database](#date-shards-and-the-coordination-database)
- [Webhook replay permit](#webhook-replay-permit)
- [Dotypos capacity and stale reservations](#dotypos-capacity-and-stale-reservations)
- [Provider load](#provider-load)
- [Trace and annotation contract](#trace-and-annotation-contract)

## Project graph

Playwright Test owns ordering, scheduling, workers, browsers, and fail-fast admission. `playwright.e2e.config.ts` defines the graph; `scripts/account-e2e-graph.test.ts` and `scripts/workspace-e2e-scheduling.test.ts` assert it.

```text
checkout-setup (teardown: checkout-cleanup)
  ├─ checkout-cases (workers: 5; paid, non-payment, and referral cases)
  ├─ account-auth (serial account lane)
  ├─ administrator-access (queued after the case pools)
  ├─ email-campaign-recipient-preview (queued after the case pools)
  └─ access-code-creation (last in config, so queued last)
```

- Keep the global worker ceiling at six. It bounds whole cases, replacing the old reservation-start permit pool.
- Dependency phases are barriers: every phase boundary stops all workers and starts new ones. Prepare the run in the one `checkout-setup` test, never in separate dependency projects, because each extra preparation project delays the case phase. Every case-phase project depends on `checkout-setup`, and `checkout-cleanup` reconciles as its teardown.
- Inside `checkout-setup`, write the run context first. Run preview readiness, then seed fixtures. Start cowork, meeting-room, office, and Team Table availability preparation after seeding because Calendar availability reads the seeded definitions. Provider preparation overlaps these phases. Build and verify the plan last.
- Register every checkout case statically in `e2e/playwright-checkout/case-catalog.ts`. `checkout-setup` asserts the prepared plan matches `workspaceE2ECaseIds`.
- Paid and non-payment cases share the one `checkout-cases` pool. The [hosted-payment permit](#hosted-payment-permit) bounds hosted sessions.
- Referral cases are non-payment pool cases. `cases.pw.ts` binds them and the paid `checkout-referral-someone-else` to their run-scoped identities through `registerWorkspaceE2ECases`' `bindCase`; see [referral cases](referral-lane.md).
- Every submitting checkout uses its own synthetic account identity. The default binder seeds and signs in a verified booker linked to a synthetic Dotypos profile, with a separate journal owner; referral and signed-out-verification cases bind their own identities. `checkout-cleanup` reconciles these journals. `contact-form`, `locale-switch`, the three `locale-smoke-*` cases, and the four `reservation-url-state-*` cases stay signed out and do not submit.
- Locale coverage. `locale-switch` checks that an unserved Accept-Language (`ru`) lands on `unservedLanguageLocale`, then switches en-US to cs-CZ and back. Each locale after those two has a `locale-smoke-<locale>` case with a lowercase ID (`localeSmokeCaseId`; the CI failure annotation drops IDs that aren't lowercase) (`e2e/cases/locale-smoke.ts`, plans in `localeSmokePlans`): its Accept-Language values redirect to its prefix, the home page's `<html lang>` and h1 match the locale and its compiled `landingHeroTitle`, the hreflang alternates list every supported locale plus `x-default`, and the header language menu switches to the next smoke locale. A new locale needs a plan there. The redirect probes run outside the browser with the bypass header and an unfollowed redirect, so no locale cookie interferes. The sitemap is empty outside production, so `app/sitemap.test.ts`, not E2E, covers its locale URLs.
- Locale runtime (deployed medians, 2026-11-10). `locale-smoke-de-de` 6.3 s, `locale-smoke-uk-ua` 6.8 s, `locale-smoke-sk-sk` 5.7 s, and `locale-switch` 6.3 s, far under the 3-minute `localeCase` watchdog. The smokes add about 19 worker-seconds to `checkout-cases`. They sit right after `locale-switch` in the non-payment order, so they're admitted after every paid case and fill workers while paid cases finish, adding only a few seconds of wall clock. They take no date shard, reservation, or permit, so the date-shard plan is unchanged. A new locale's smoke should cost about the same. The smokes' browser-acceptance test adds about 15 seconds to whichever Bun test shard it lands in until `test-timings.json` is next refreshed. `account-locale-preference` (median 34.4 s) runs inside the serial account lane, so it adds that much to the lane's length.
- Accessibility locales. `playwright.accessibility.config.ts` (`test:accessibility`, not part of the CI E2E run) audits every supported locale with axe (`auditedLocales` is the registry list). ARIA snapshot files exist only for `ariaSnapshotLocales` (cs-CZ and en-US); other locales get axe only, and `e2e/accessibility/accessibility-audit.test.ts` fails if a snapshot file for another locale is committed. The signed Pay audit holds one Dotypos sandbox reservation per case and runs serially, so each new locale adds one serial case of about the same length as an existing one.
- The shared submission path prepares the selection, activates `#reservation-continue`, fills the contact step (including the repeat-email field when rendered), then activates `#reservation-submit`. Most cases book for someone else and keep their planned contact; meeting-room and office links set `customer=contact`. `checkout-cowork-basic` books as the account.
- `checkout-signed-out-verification` is a non-payment pool case. It submits from the signed-out contact step, sends one verification email, then verifies by code or, when `login_email_code` is off, by link; it returns to the contact step, saves the profile, and continues to `/checkout/pay`. Its watchdog is `checkoutCase + authDelivery`. The send shares the runner IP's five-per-ten-minute Better Auth limit with the account lane, whose ledger spends four sends, so the case can bring the combined count to five.
- `checkout-agent-booking` is a paid pool case on its own open-space date with its own seeded account. An AI agent's OAuth round is denied on the cs-CZ consent page and allowed on the en-US one; the agent calls `start_reservation` over MCP with its bearer token, and the shared paid flow (`executeCheckoutFlow` with `startReservation`) pays the returned Pay link in the browser. After fulfillment, `get_reservation_status` must report `payment_status: "paid"` and `list_my_reservations` must list the order. Its watchdog is `checkoutCase + customerMcpCase`. See [customer agent OAuth clients](fixtures.md#customer-agent-oauth-clients).
- `reservation-status-isolation` runs as the `assert-reservation-status-isolation` checkout step (`e2e/checkout/reservation-status-isolation.ts`): the booking session reads its own order and is refused another; a signed-out session opening its status link lands on `/<locale>/auth/sign-in?returnTo=<status>&for=reservation`.
- Keep `checkout-cases` one worker below the global ceiling. Playwright can queue `account-auth` behind every `checkout-cases` test in the phase, and the cap leaves the account lane a worker from the first batch.
- Register `checkout-cases` cases alternating paid and non-payment, each longest median first, so about three hosted sessions are in demand at a time. Re-sort by deployed medians when you add cases.
- `access-code-creation` sits outside the checkout case catalog and planner. Never add its case to `workspaceE2ECaseIds`. It drives an admin browser session (`openAdminSession`) inside the shared `runtimeTest` fixtures (`runEffect`, `E2EDatabase`). It is the last project in the config, and Playwright queues top-level projects in config order, so it takes the first worker that frees up (today the account lane's) rather than a first-batch slot. Under `maxFailures: 1`, a case failure stops its admission; it keeps its own interruption-safe cleanup.
- `email-campaign-recipient-preview` and `administrator-access` follow the same admin-case pattern and sit before `access-code-creation`, so none takes a first-batch slot. All build on `e2e/admin-case.ts` (`openAdminSession`, a signed-out `E2EBrowserSession` without a HAR, bound to the case Scope, plus action barriers), prime through `session.primePreviewAccess`, drive every step through `session.use`, close the session in cleanup, run through the [case runner](#trace-and-annotation-contract), and sign in through a seeded administrator ([fixtures](fixtures.md#administrator-sessions)); put further admin cases there instead of copying helpers.
- `administrator-access` (`e2e/administrators/administrator-access.pw.ts`) holds two short seeded-session cases with their own journal owners. `administrator-sign-in-return` asserts that a signed-out admin URL with a query answers 307 to the localized sign-in page with the encoded `returnTo`, that the browser shows the sign-in form there, and that a seeded administrator opening that `returnTo` sees admin content. `administrator-non-administrator-refusal` asserts that a seeded account without the grant gets a 404 document at `/en-US/admin` without a redirect.
- The `administrator-access` project also runs `e2e/administrators/administrator-agent-tools.pw.ts`, which connects the [CIMD test agent](fixtures.md#customer-agent-oauth-clients) for `reservations:read`, `offline_access`, and `administration` with one en-US consent round. Both cases share `runAdministratorCase` (`e2e/administrators/administrator-case.ts`) and use the longer `administratorAgentToolsCase` watchdog. `administrator-agent-tools` (a seeded administrator) expects the consent page's administration section, the scope in the grant, the `admin_*` tools listed after the customer tools, `admin_list_sessions` read-only and answering `{ items }`, and `admin_revoke_session` (destructive) with a random session ID and no `confirm` answering `confirmation-required` with the `administration.listSessions` preview. It then deletes its own account's grant, and the same token must list no `admin_*` tools. `administrator-agent-tools-customer-refusal` (an account without the grant) expects no administration section, a grant without the scope, no `admin_*` tools, and `admin_list_sessions` refused as an unknown tool. Each case writes PII-free evidence (tool names and counts, annotations, result keys) to `e2e-artifacts/administrator-agent-tools/<case>.json`, which CI uploads as `workspace-administrator-agent-tools-<run>-<attempt>`.
- The `administrator-access` project also runs `e2e/administrators/invoice-customer-download.pw.ts` (`administrator-invoice-customer-download`, watchdog `administratorInvoiceDownloadCase`). A seeded administrator issues a manual invoice for a journaled synthetic profile, and that profile's seeded account downloads it ([fixtures](fixtures.md#administrator-sessions)).
- No E2E case consumes a real magic link that lands on an admin URL. The account lane's ledger already spends the whole budget (four sends, four verifications), and every one of its links must land elsewhere. The reauthentication account is deletion-pending, so it can't act as an administrator. The `returnTo` landing after a link or code is covered by the sign-in functional tests. A real-link admin case would need its own lane case (`account-admin-sign-in`, last in the catalog, `["send", "verify"]`) that waits out one quiet window. That adds up to ten minutes to the lane (`accountCase` already budgets one wait) and needs an explicit, documented allowance in `catalog.test.ts`.
- Keep Effect inside each Playwright test for domain workflows, semantic steps, tracing, provider coordination, cleanup, and finalizers. Don't reintroduce an Effect case aggregate, a reservation priority pool, or a custom browser launcher. `runE2ECase` runs one Playwright test's case; it is not an aggregate.

Run the synthetic scheduler harness from `apps/deskohub-workspace` with `bun run test scripts/workspace-e2e-scheduling.test.ts`. It runs the real graph once to pass and once with a checkout failure, and asserts the account lane and access-code queueing. Prove a graph change with it, not only a graph assertion. Synthetic results aren't deployed-run evidence.

## Hosted-payment permit

Unbounded hosted sessions produced Nexi sandbox error pages, and a one-session bound stretched the case phase past the case watchdog. Three sessions per suite is the measured operating bound, not a provider guarantee; three overlapping suites hold at most nine.

- Bound only the hosted portion of a paid case. Paid cases run their preparation and post-payment validation in the shared pool. Mock runs keep the same limit on open hosted sessions and the shared effects inside those steps.
- Wrap the span from payment submission through the return to the checkout status page (for injected terminal cases, through the terminal-state preparation) in `WorkspaceE2EHostedPaymentPermitService.withPermit` (`e2e/coordination/hosted-payment-permit.service.ts`). The single [sandbox restart](nexi-sandbox.md#sandbox-restart) stays inside the same hold. Release it before `replay-payment-webhook` so it never nests with the webhook replay permit.
- Playwright workers are separate processes, so the permit is a FIFO ticket queue in the run's `e2e-artifacts/checkout/hosted-payment-permit/` directory, keyed by run ID. It doesn't use the coordination database, so manual and local runs enforce it too.
- `checkout-setup` creates the queue and its generation marker. The permit never recreates them; a missing or replaced marker fails every waiting and holding case.
- A finalizer releases the ticket after success, failure, timeout, or interruption, including while waiting.
- Reclaim a ticket only when its holder process is gone: the PID no longer runs, is a zombie, or has a different procfs start time (a recycled PID). Never reclaim on time; a frozen holder keeps its slot until the case watchdog or Playwright ends it.
- Any queue read or write failure, including the release, fails the case.
- The wait counts toward the case watchdog but not the hosted steps' semantic timeouts. Every admission logs `HOSTED PAYMENT PERMIT <operation> admitted after <s>s`; read those waits before you blame Nexi or the scheduler.
- Changing the capacity or widening the boundary needs the same five concurrent exact-SHA soak rounds as any provider-boundary change (see [Dotypos capacity](#dotypos-capacity-and-stale-reservations)).

## Processes and browsers

- `scripts/workspace-e2e.ts` runs the checkout config and `playwright.instant-navigation.config.ts` concurrently. Instant navigation takes no lease, doesn't depend on the checkout graph, writes a separate output directory, and fails the run after checkout finishes without triggering checkout fail-fast.
- Instant navigation's `administration-navigation` project depends on `administrator-setup`, which seeds one synthetic administrator (owner `instant-navigation-administrator`). It persists the run id and then the journal in the config's own `e2e-artifacts/instant-navigation/`, never the checkout suite's, because Playwright clears each config's output directory at start. Its teardown, `administrator-cleanup`, reconciles that journal. Each admin test gets its own browser session from the `administrator` fixture (`instantNavigationAdministratorTest`, over the worker's `administratorRuntime`), primed and signed in with its own short-lived session, and drives it through `session.use`. The other instant-navigation tests are anonymous and keep Playwright's own `page` fixture. The opt-in review screenshot also creates a run-scoped synthetic Dotypos profile for the customer calendar and expires it in the test's `finally` block. Without `WORKSPACE_E2E_BASE_URL` (local `next dev`), these projects skip. The other navigation projects never wait for the setup.
- Build every child environment with `workspacePlaywrightProcessEnvironment` so each config gets its own transform cache. A shared cache can hand one config a half-written module.
- The launcher passes children only `toPlaywrightEnvironment(environment)`. The `no-raw-environment-in-e2e-launcher` Grit rule rejects `process.env` and `Bun.env` in `scripts/workspace-e2e.ts`. Elsewhere in TypeScript config files, use the app's typed `env` and declare config-owned inputs in the root environment schema.
- Never project app-only variables into E2E config or use app PostHog variables as E2E telemetry fallbacks; E2E telemetry uses only `WORKSPACE_E2E_POSTHOG_*`.
- Workers read shared preparation only from private, versioned, shape-checked files under the ignored artifact root.
- Playwright owns one browser per worker. The runner may create one isolated context per test but never launches or closes the browser. The devbox-only agent evals are the exception: each run launches its own browser for an external harness to attach to ([agent evals](agent-evals.md#what-one-run-does)). Capture failure diagnostics before closing the context. Playwright flushes HAR on context close, so the browser session closes the context before it sanitizes the HAR, and only the sanitized copy leaves it. Each checkout test's fixture owns one Scope for its browser sessions; the case's session opens there on first use, inside the case runner, so a browser that fails to open stays the case's failure. A genuine failure captures the artifacts in `e2e-artifacts/checkout/cases/<case id>/` while the session is open: `error.txt` and `browser-diagnostics.txt` from the suite, then `session.captureFailureArtifacts`, which writes the capture logs and the snapshot and closes the session to export `network.har`. The `case-finalization` phase closes the session in a bounded finalizer, overlapping owned-reservation cleanup; the fixture's Scope closes whatever remains.
- Each worker's E2E database pool holds at most two connections.
- Build every Playwright Effect runtime in a worker-scoped fixture with `withE2ERuntime` (`e2e/runtime-fixture.ts`), passing the typed Layer the config needs. Never provide `E2EDatabase.layer` per call: each provision opens and closes its own pool. Pass `tracing` only for runtimes that export spans (checkout and `checkout-cleanup`); it parents runs on `WORKSPACE_E2E_TRACE_PARENT` and flushes the export only after the runtime's finalizers ran. A fixture that reads the environment when it starts needs the file's skip at its top level or in a hook, because Playwright sets up a test's fixtures before its body runs.

## Fail-fast and cleanup

- `maxFailures: 1` and `retries: 0`: Playwright stops admitting cases after the first failure.
- One exception: a case the Nexi sandbox itself stopped (`findNexiSandboxFailure` in `e2e/checkout/nexi-sandbox-failure.ts`) ends as skipped with a `nexi-sandbox-failure` annotation, so the other cases go on. It has not passed: the launcher fails the run for it, and [resuming a run](#resuming-a-run) executes it again in full. Add a code there only when it proves Nexi's own fault; a timeout alone never does.
- A 5xx from any of Nexi's own hosts counts only when it came during the current payment and the browser is still on Nexi's page (`classifyNexiHostedPage`). `provider_script_missing`: the sandbox's 3-D Secure page is blank because Nexi answered its script with an error, so the step stops at once.
- A step that starts a payment stops as soon as the Pay page shows a new alert (`explainFailedPaymentStart`). `nexi_payment_session_unavailable` needs the app's own runtime log of a 5xx without an error code for exactly this payment attempt (`nexi-page-creation-refusal.ts`), because the attempt stores no reason. `nexi_payment_session_refused` (4xx, or a 5xx with a code) and `checkout_payment_not_started` (every other failure, or no proof within 30 seconds) stop the run. The app logs only `GW`/`PS` codes, so a 5xx with another code still reads as one without.
- `nexi_payment_session_unanswered`: the payment attempt has no session, and the app answered 29 to 33 seconds after the start of the database transaction that stored the attempt, which fits the 30-second Nexi request limit. Slow work of ours inside that transaction, or between it and the answer, counts towards that time too.
- `nexi_rejected_payment_unsettled`: Nexi showed its error page, the runner ended the app's attempt to restart it, but Nexi still lists the authorization as `PENDING`, so the app answers `payment_settling` and rightly opens no second payment. The preview's Vercel log line `Payment retry provider state read` shows the operations.
- `checkout-setup` writes `run-context.json` before it leases or seeds anything. Keep every side effect after that write; the launcher skips cleanup recovery when no run context exists.
- Each running test owns its `CheckoutFlowState` values. Its finalizer may cancel only captured reservation IDs or an exact-order lookup. Write a private per-case cleanup journal before execution, and persist finalizer completion before the test settles.
- `checkout-cleanup` uses a minimal runtime that doesn't need provider-permit connectivity. It skips a second cancellation for journaled completions but still waits for their convergence. Only it may use the broad locale, product, and time lookup, and only for states whose exact finalizer didn't finish.
- A fail-fast suite can exit before Playwright schedules teardown. After a nonzero exit, the launcher runs `--project=checkout-cleanup --no-deps` once with a fresh output directory, keeping the original run context and journals. The suite stays failed even if recovery passes; never rerun ordinary cases during recovery.
- Keep the Playwright watchdog longer than the longest semantic case plus artifact and cleanup budgets (`workspaceE2EPlaywrightCheckoutTimeout`), so Effect finalizers win every timeout race.
- Propagate Effect's `AbortSignal` into browser work and close the interrupted case's context so it stops; an interrupted case closes its session in finalization without capturing artifacts.
- Deduplicate cleanup targets and cancel independent Dotypos reservations concurrently, collecting every exit.
- A successful Dotypos cancellation is issued, not converged. Before releasing the date shard, poll the active-overlap read model that capacity validation uses until every cancelled ID is absent or cancelled, including finalizer cancellations (without cancelling them again). Absence from the generic reservation list isn't enough.
- The `suite-cleanup` phase span fails whenever cleanup fails.

## Resuming a run

After an attempt that only the Nexi sandbox stopped, "Re-run failed jobs" on the same workflow run executes just the tests that haven't passed yet. `.github/actions/workspace-e2e-progress` decides this from the workflow commit; the exact-SHA runner only reports what its own attempt did (`e2e/run-report.ts`).

- The log ends with `WORKSPACE E2E RESUMABLE` or `WORKSPACE E2E NOT RESUMABLE: <reason>`. The step summary lists which kept passes come from which attempt and what is pending.
- The summary's failure table has at least one row for every earlier attempt of the run: its known test failures, marked as Nexi's or not, or that it left no complete record. Each row links to the attempt. The table is not a full list of what went wrong: it says nothing about other steps of an attempt, and a suite with a failed test shows only that test, even if its cleanup failed too. An attempt has no complete record when its tests never started, when it left no report (also on a commit older than the report), when it failed before the restore step or after its tests passed, or when "Re-run all jobs" came later. The last three cases also drop the details of the attempts before them.
- A pass counts only for the same run, workflow commit, target SHA, preview URL, backend revision and generation, selected flows, and payment provider. The run succeeds only when every selected test has passed under that binding, or skipped by its own rule in the attempt that succeeds.
- A skipped test is never carried over. It decides again in every attempt, because a release flag can change in between.
- Ordered tests run again together. The tests of one file and project form a group, and unless all of them passed the whole group repeats. Exempt a project through `independentProjects` in its Playwright config only when none of its specs uses serial mode.
- The launcher reports every suite it started. A suite without a report counts as `missing`, and one whose process exits with an error counts as `failed`.
- Any other failure of a test or suite, a test that didn't run, a cancelled test step, or a missing report discards all passes, so the next attempt runs everything. So does an attempt that failed before the restore step or after its tests passed.
- Passes survive a failure outside the tests in two cases: the tests never started after the restore step, as when the shard lease fails, or a later step failed after only Nexi had stopped the tests. "Re-run all jobs", nightly runs, and Unlimited recovery also start from zero.
- Setup, seeding, and cleanup projects run in every attempt. Keep each case independent of the others in the pool; a later attempt may run it alone. Test titles must be unique within a file and project.
- Nexi gets no automatic retries from this. Start another attempt only when there is a reason to expect Nexi to answer.

## Date shards and the coordination database

Supported concurrency is three simultaneous exact-SHA runs (`workspaceE2EConcurrentRunTarget`).

- **Shards.** Cases use dates 14 to 90 days out, split into three round-robin weekday sequences. Partition the canonical weekday sequence by absolute date before filtering availability, so a changing provider snapshot or a run crossing midnight can't move a date between shards. Validate every selected date through the deployed availability route; never add an app query parameter or runner capacity mutation.
- **Per-run date use.** Ordinary open-space cases share a date up to four reservations (`workspaceE2EMaximumSameDateCoworkReservations`). Calendar-sale open-space dates and reserved-desk dates take one reservation each and stay distinct from the shared open-space dates and from each other. Meeting-room cases use distinct dates, including those a whole-day booking touches. The paid office case uses one Thursday-to-Friday range with the Thursday assigned through the shard. The reservation URL-state cases (`e2e/cases/reservation-url-state.ts`) never hold a reservation but need their selection available: the office cases take a second, separate office range from the shard inside the one-month booking window, and the meeting-room case takes its own trailing four-hour slot.
- **Allocator.** The trusted `.github/actions/workspace-e2e-allocation` action leases a shard before dependency install. It's authored in TypeScript and Effect and committed as a dependency-free ESM bundle; rebuild with `bun --cwd apps/deskohub-workspace e2e:coordination:build-action`, which strips Bun's `node_modules/.bun/<package>+<peer hash>/` store directories from module comments so unrelated lockfile changes don't make CI's bundle diff fail. The runner receives the one-based shard as `WORKSPACE_E2E_ALLOCATION_SHARD`; its identity fallback exists only for compatibility.
- **Database.** A separate long-lived Neon project, `workspace-e2e-coordination` (`round-lab-38509127`, org `deskohub-workspace`, `aws-eu-central-1`, database `neondb` on the default branch), with no Vercel integration. Never coordinate through an app production, development, or preview database. Provision or migrate it from a trusted session with `WORKSPACE_E2E_COORDINATOR_ADMIN_DATABASE_URL` set only for that process: `bun --cwd apps/deskohub-workspace e2e:coordination:provision`.
  - The admin URL is the owner's direct URL: `neonctl connection-string --project-id round-lab-38509127 --role-name neondb_owner --database-name neondb`. Pass it straight into the process; never print it.
  - The provisioner migrates, seeds the pool, and grants, but expects both login roles to exist. Create `workspace_e2e_allocator` and `workspace_e2e_provider_permit` once with SQL (`CREATE ROLE … LOGIN PASSWORD …`, no other attributes), not through Neon Console, CLI, or API.
  - CI reads their direct URLs from the `workspace-checkout-e2e` environment secrets `WORKSPACE_E2E_COORDINATOR_DATABASE_URL` and `WORKSPACE_E2E_PROVIDER_PERMIT_DATABASE_URL`.
- **Lease rules.**
  - Each transition locks the fixed pool row in a serializable transaction. PostgreSQL needs `SELECT` and `UPDATE` on the pool for `SELECT ... FOR UPDATE`.
  - A partial unique index is the one-owner-per-shard backstop. A generated identity is the FIFO ticket.
  - The owner is repository, run ID, and attempt. Keep an existing assignment for the same owner and prefer the PR-derived shard.
  - Every SHA of a PR shares its branch's Neon preview database, so a lease also holds its `preview_branch` exclusively, with a partial unique index as the backstop. A request whose branch is held keeps its FIFO ticket and doesn't hold back requests for other branches. Requests without a branch, from an allocator that predates the column, take no branch.
  - Retry only classified serialization failures.
  - Reclaim an owner only when `/actions/runs/{run_id}/attempts/{attempt}` reports `completed`. Fail closed on missing or failed lookups.
  - Never use a TTL as lease authority, because Dotypos has no fencing token. Release only your own owner; later acquisitions reconcile owners left by interruption.
  - A fourth contender waits in FIFO order and fails before setup with supported-concurrency context when its wait expires.
- **Credentials.** CI holds only the allocator's direct URL, never an admin URL or Neon API credential. Allocator jobs need `actions: read` and `contents: read` plus status publication, not repository writes. Never pass the allocator URL or role to exact-SHA code.
- Don't restore a global workflow lock on the Dotypos sandbox while the allocator and permits stay healthy.

### Dedicated preview lease reader

The on-demand preview path is offline. The normal coordination provisioner, allocator and provider verification permit still use the existing roles. Neither that provisioner nor a workflow runs `provisionPreviewLeaseReader`.

Before activation, obtain separate approval for operator setup on the coordinator. Verify the project, default branch, direct primary host and database independently. Use a dedicated ordinary login named `workspace_e2e_lease_reader` with no memberships, owned objects or elevated attributes. Never reuse an allocator, permit or database owner login. Keep credentials and their delivery out of PR runs.

The standalone `provisionPreviewLeaseReader` effect expects the migrated coordinator and that pre-existing role. It resets that role's direct database and coordination schema grants in a transaction. It grants database connect, schema usage and column reads for the fixed `branch-lease.mjs` lookup. The check must roll back if those grants cannot be confirmed or wider coordination privileges remain. It leaves other schemas, PUBLIC and unrelated roles untouched. Check inherited database defaults, temporary object privileges and any unrelated access separately with the operator. [PostgreSQL applies database-wide default privileges as well as schema-specific defaults](https://www.postgresql.org/docs/current/catalog-pg-default-acl.html).

Keep the reader URI separate from the independently pinned primary endpoint digest. Use the [preview workflow](preview-workflow.md) connection contract. Before enabling the adapter, verify the protected runner's pinned driver and TLS path, read-only client options, role grants and live lease changes. A queued or released request must never authorize work. The disposable PostgreSQL exercises cannot establish live Neon behavior.

## Webhook replay permit

The synthetic `replay-payment-webhook` step confirms the Dotypos hold and sends the paid-reservation emails through the deployed handler. Nexi and mock replays both hold the distributed permit because they share Dotypos and fulfillment work.

- Admit one replay across all suites with a transaction-scoped PostgreSQL advisory lock in the coordination database, through `WORKSPACE_E2E_PROVIDER_PERMIT_DATABASE_URL`.
- Treat the permit as load control, not provider-side fencing. A lost coordinator connection releases the lock while the replay's HTTP request may still run, so keep unique order and idempotency identities on every protected operation.
- Hold the lock for a one-second quiet cooldown after every success, failure, or interruption, so two emails per fulfillment can't form a shared Resend team burst. Never retry the webhook.
- Each worker runs one lock query at a time (worker-local semaphore), leaving a second pool connection free for interruption cancellation. The six-worker ceiling bounds the run-wide queue.
- CI sets `WORKSPACE_E2E_PROVIDER_PERMIT_REQUIRED=true`. Every parallel checkout run, including manual runs, fails closed without the permit URL; a worker-local fallback can't bound a suite-wide limit.
- The semantic step timeout starts after admission. The step span includes the wait, and the case watchdog bounds both.
- Keep hosted payment, genuine webhook delivery, work after the replay response, and unrelated provider calls outside the permit. Don't key it on step-name strings, extend it to later stages, or change its capacity without exact-run evidence.
- The permit role is SQL-created with connect-only access and no role memberships. Neon Console, CLI, and API roles inherit `neon_superuser` and are unsuitable. The provisioner refuses to commit if the role has elevated flags or memberships.
- Register the full permit URL plus host, database, user, and password with the process redactor before building its SQL Layer. The trace exporter censors `server.address` and `db.namespace`.

## Dotypos capacity and stale reservations

`bun --cwd apps/deskohub-workspace e2e:capacity` runs a read-only aggregate validator (`e2e/capacity.ts`) against the E2E Dotypos cloud in every CI run. It prints no identifiers. Each group must meet a provisioned minimum sized for the supported runs plus one headroom run (`workspaceE2EProviderHeadroomRuns`) and, where listed, a remaining minimum after peak overlapping active reservations:

| Group | Provisioned | Remaining |
| --- | --- | --- |
| `cowork:open-space`, no `monitor:` tags | 16 seats | 8 seats |
| `cowork:reserved-desk`, no `monitor:` tags | 4 seats | 2 seats |
| `cowork:reserved-desk` plus exactly one monitor option's `monitor:` tags, per option | 4 seats | 2 seats |
| `reservation:meeting-room` | 4 tables | 1 table |
| `reservation:office` | 1 table, 2 seats | Not checked |
| `cowork:open-space`, `reservation:table` | 1 table with at least 2 seats | Not checked |

Groups count only enabled, displayed tables with an ID and a positive seat count, and use the same candidate predicate as table assignment. Legacy `tier:basic`, `tier:plus`, and `tier:profi` tags are report-only and satisfy no group, so inventory tagged only with legacy tiers fails.

Use peak overlap, never a sum across unrelated dates, and never treat meeting-room seats as room concurrency. Query whole first and last candidate dates. Change table seats or rooms operationally in Dotypos, then rerun the validator; never change capacity from the runner.

The same command also observes the account and referral fixture table after the workflow's queue and lease wait. Before reading tables it declares a 50-minute execution interval `[S,E]`. The bounded reader (`e2e/integrations/fixture-capacity.ts`) preserves provider table order and uses the shared fixture selector. It reads all owners' active half-open overlaps in the past `[S-2d-2h,E-2d]` and future `[S+120d,E+120d+2h]` envelopes. Days are fixed 24-hour offsets. Each window compares peak occupied seats, processing ends before starts at equal times, plus four past or two future one-seat fixtures per supported concurrent run. Cancelled reservations are excluded; an expired customer's active reservation still counts.

This fixture read uses generated schemas, complete pagination metadata, and cloud and record-ID validation. It makes no retries, follows no redirects, and disables proxies. Its ceilings include token and table requests: ten physical requests, three pages per traversal, 100 records per page, 30 seconds per request, ten minutes elapsed, 1 MiB per response, and 16 MiB total. A timeout, exceeded limit, malformed or incomplete response, token404, table404, or later-page404 yields Unknown. Only an empty first reservation-page404 after successful token acquisition and an independent complete nonempty table/cloud read means empty. The checkout aggregate read keeps its existing provider policy; these fixture-reader limits do not describe it.

At command start, stale fixture admission is removed. After both reports pass, the command atomically writes a mode-0600 observation to `apps/deskohub-workspace/.workspace-e2e.local/fixture-capacity.json`, outside `e2e-artifacts`. It contains aggregate counts and digests binding the target SHA, immutable preview, run attempt, provider/database configuration, ordered table inventory, selected table, and its seat capacity. Public output contains intervals, observation times, counts, and per-window capacity only. Keep this private file out of uploads and retain no old observation for a new target.

Both fixture wrappers converge on `createSyntheticReservationAt`, which requires a current successful observation and matching target, configuration, table inventory, capacity, one-seat demand, and covered fixture interval. It rechecks the cutoff after asynchronous intent journaling immediately before provider creation. Missing or failed admission stops creation; the writer never refreshes it. Cancellation and cleanup remain available after expiry. This enforces the same finite admission bound for direct local calls. Run `e2e:capacity` with the same decoded environment and `TARGET_SHA` before local E2E, and finish fixture creation within its interval. Queueing before the command consumes none of that interval.

Capacity is an observation, not a provider-side reservation or transactional snapshot. Coordinate other provider-backed writers through terminal cleanup, or account for their bounded demand within supported concurrency. Changed provider inventory or unknown writers invalidate the capacity claim. Keep `cleanup_stale_e2e_reservations` off during this observation and validation campaign. After a source-head change, record historical campaign results separately and start fresh exact-head evidence; never reuse an older observation or artifact.

Focused offline checks from `apps/deskohub-workspace`:

```bash
bun run test e2e/fixture-capacity.test.ts e2e/integrations/fixture-capacity.test.ts e2e/account/fixture-capacity.test.ts e2e/reservation-intents.test.ts scripts/workspace-e2e-capacity.test.ts
```

`e2e:cleanup-stale` is dry-run by default and applies only with `--apply`, which the workflow passes when `cleanup_stale_e2e_reservations` is set on a manual dispatch. It cancels only reservations whose customer name has the `Workspace E2E ` prefix and a `delivered+…` email on the test domain or the legacy `resend.dev` simulator domain, and whose embedded timestamp is at least two hours old (the job timeout is 50 minutes). If any candidate's details can't be read, it cancels nothing. Don't request it during a load soak.

Before you raise supported concurrency or loosen a provider boundary:

1. Confirm the validator passes.
2. Start the supported number of exact-SHA previews together and repeat the soak at least five times with controls unchanged.
3. Confirm every run passes, cleanup converges to zero active E2E reservations, no shard runs out, and provider p95 doesn't regress.
4. Then narrow the boundary, locking only the shared resource.

## Provider load

- `pollUntil` keeps fixed spacing. Opt into `initialIntervalMs` backoff only for reads that aren't rate-limited (PostgreSQL). Dotypos-backed polls, including the availability route, keep fixed spacing because Dotypos answers bursts with 429.
- Interval-based availability in the app stays pending while a user is still editing its inputs and coalesces intermediate queries. Keep the immediate first query and the final selection. Parallel browsers otherwise multiply edits into enough Dotypos and Calendar loads to strand the last request.
- Preserve parallel payment coverage unless exact-run evidence shows a concurrency-specific failure.

## Trace and annotation contract

The wrapper exports an OTLP trace to PostHog under service `deskohub-workspace-e2e` and propagates its context to every worker.

- One root `e2e.run` span, fixed `e2e.phase` spans (readiness, fixture seeding, provider and cowork, meeting-room, and office availability preparation, case construction, per-case finalization, suite cleanup). The preparation phases all run inside the one `checkout-setup` test and stay separate spans, one `e2e.case` per case, and one `e2e.step` per semantic step.
- Fixed low-cardinality span names, code-owned IDs, native span duration, and `e2e.timeout_ms` for the configured timeout.
- Closed outcomes `passed`, `failed`, `timed_out`, `cancelled`; closed failure kinds `error`, `defect`, `timeout`. `e2e.execution_context` is `manual` or `ci`. `e2e.run.id` is `<GITHUB_RUN_ID>-<GITHUB_RUN_ATTEMPT>`.
- A failed replay step may add `e2e.failure.code` only after decoding it against the route's fixed error allowlist. Discard unknown bodies.
- Shard number and count are allowed numeric attributes. Never attach preview URLs, dates, provider or database identifiers, customer, order, or reservation data, raw errors, secrets, or artifact contents. Export goes through the same censoring as Workspace logs.
- Export and shutdown are bounded; PostHog availability never changes the E2E result. Without an ingest token, runs work without remote traces.

The launcher runtime also observes the actual root span locally in `e2e/soak-native.ts`. After the root ends, `e2e/soak-evidence.ts` reads the run's ownership journals and queries active reservations across every recorded intent interval. It emits one `C18_SOAK_EVIDENCE` JSON line through the existing job log. The line contains native timestamps, run ID, attempt, target SHA, counts, and source/query/response digests. It contains no customer or reservation IDs, contacts, or URLs. Remote trace export is independent.

Reservation creation records an intent before the side effect and the returned ID afterward. Checkout and account journal writers preserve these intents through finalization. Every admitted case and registered account owner must have a journal; booker owners identify their case so disabled nightly and unavailable office cases can be omitted. The read-only query scans every active-overlap page and resolves all returned customer IDs, including deleted profiles. It counts run owners by exact synthetic contact or journal/DB ownership, without requiring a paid order, payment attempt, finalizer marker, or provider reservation link. `NEW` and `CONFIRMED` are the existing overlap query's active inventory; its results retain the cleanup check for `status !== "CANCELLED"`.

An absent, duplicate, failed, interrupted, incomplete, or incorrectly identified native root produces no proof. Unknown owner, case, interval, customer, or page coverage also produces no proof. A capture or output failure logs `C18_SOAK_EVIDENCE_UNAVAILABLE`; collectors reject a receipt accompanied by that marker. Capture failure does not replace the application's result. A nonzero observed count remains nonzero in the receipt.

The runtime has no authoritative target ref input. Offline projection joins the native run ID, attempt, and SHA to the same accepted run's exact-attempt resolver and unique `test-e2e` job. The ref comes from that resolver's `TARGET_REF`, checked with its `TARGET_SHA`, immutable `TARGET_URL`, actual checkout SHA, and source digest. Workflow `head_branch`, local Git refs, and shared SHA statuses do not supply the target ref. Missing, duplicate, or mismatched join evidence is rejected. Schema-2 aggregate evidence still needs the parent's approval of its exact bytes; a receipt alone does not certify a soak round.

Every checkout, account, and admin case runs through `runE2ECase` in `e2e/case-runner.ts`, which owns this contract: the case watchdog, step deadlines, `e2e.case` and `e2e.step` spans, `CASE` and `STEP` log lines, the terminal step, outcome classification, the `provider-verification` step permit, and the settle order: body, `onFailure` hook, cleanup (the `case-finalization` phase), case span, then annotation. Lane-specific work belongs in the body, `onFailure` (checkout's browser artifact capture), or `cleanup`; never wrap steps or report failures beside it. `E2ETelemetryService` is its seam: the production adapter exports spans and writes annotations only in GitHub Actions runs, and `services/telemetry.mock.ts` records both in order for tests.

Emit one GitHub check annotation for the genuine failed or timed-out case after its finalizer completes. Include only the case ID, terminal step ID when known (the innermost failed step when steps are nested), closed outcome and failure kind, and an optional allowlisted failure code. Never annotate interrupted siblings. Give every step an imperative kebab-case ID such as `replay-payment-webhook` or `verify-profile-navigation`; the formatter in `e2e/github-actions.ts` writes any ID outside `[a-z0-9-]` as `step=invalid`. The account lane test checks its case step IDs through that formatter.
