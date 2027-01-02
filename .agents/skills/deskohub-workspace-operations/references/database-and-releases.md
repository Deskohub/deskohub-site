# Database changes and releases

## Generate migrations

Generate Drizzle migrations, journals, and snapshots with `bun run db:generate` from `apps/deskohub-workspace`. Drizzle reads the schema (`db/schema/migration-schema.ts`, the application's schema plus columns kept only for earlier releases, and `db/schema/auth.ts`) and writes migrations under `packages/workspace-backend/src/db`. Never hand-write migration metadata or journal entries.

## Database connections

Each function instance opens at most 10 Postgres connections, as before the Effect 4.1 upgrade when one `pg.Pool` served everything:

- The Workspace's native Effect pool (`@effect/sql-pg`, built once per process with `shareAcrossRequests` in `packages/workspace-backend/src/db/database-provider.ts`): 8 connections for Effect SQL, Drizzle and advisory-lock sections, which take at most half of them. Better Auth's own `pg.Pool` (drizzle node-postgres, `packages/workspace-backend/src/db/auth-database-pool.ts`): 2. They share no connection, so nothing joins a transaction across them.
- Opening a connection and waiting for a free one are bounded at 15 s. Each statement is bounded at 10 s on the client, from when it gets its connection, and fails with a retryable `StatementTimeoutError`; interrupting it sends a CancelRequest. `statement_timeout=10s` is also sent at startup, but Neon's pooled endpoint accepts and ignores it (`show statement_timeout` is 0 there), so in production only the client bound holds. BEGIN and COMMIT are not bounded on the client.
- Named prepared statements are off (`prepare: false`). Neon's pooler tracks them, but a transaction-mode pooler that doesn't fails them inside transactions, and a cached plan whose result type a migration changed fails the transaction it runs in.
- Released connections close after 5 s idle (the native pool's reaper takes up to 10 s). Both pools report each release to Vercel's `attachDatabasePool` through one emitter (`db/database-release-reporter.ts`), which keeps the instance awake 10.1 s after the last release, so idle connections close before it suspends. A connection whose backend went away while the instance was frozen is retired on its socket's close, and the next caller gets a new one.

## Release Workspace production

Every push to `main` that touches Workspace inputs deploys production, so merging is the release. `.github/workflows/deploy-workspace-production.yml` runs this sequence; keep it:

1. Typecheck Workspace and record the serving Vercel and Cloud Run releases. Build an unpromoted Vercel deployment. If the GCP release gate is enabled, apply the foundation and stage the immutable Cloud Run image, which carries the feature flag snapshot the Vercel build just read, without shifting traffic or updating workers. Check the tagged candidate's IAM-protected health when a backend already serves production. On the first Cloud Run release, the services are created during cutover.
2. Run pending migrations against the production Neon branch.
3. Check auth readiness on the staged Vercel deployment.
4. In the cutover job, promote Cloud Run and its workers, verify Cloud Run health and the public webhooks service's anonymous health, and promote Vercel. Verify canonical Vercel smoke and recheck Cloud Run health, then record in the release record that the release passed its checks. Until then the release counts as unverified, and every later release refuses to start. If only the recording fails, the run rolls nothing back and is red. Follow "Passed, but not recorded" in `verify-production-deploy-rollback`.
5. When a check or an earlier cutover step fails, the finalizers restore each provider whose promotion may have started and verify the recorded baseline. A failed rollback is marked `recovery-needed`. Use the deployment artifacts and the manual recovery path in `verify-production-deploy-rollback` if recovery cannot finish. The same skill says which failures lock later releases and how to unlock them.

After the canonical smoke check passes, the last step submits the production sitemap's canonical URLs to IndexNow with `apps/deskohub-workspace/scripts/submit-indexnow.ts`. It runs after the rollback and failure steps, with `continue-on-error`, so a failed or cancelled submission never fails or rolls back the release. A failure shows up as a `::warning` annotation on the run. The step log records only the HTTP status, host, and URL count, never the key. IndexNow verifies the key at `/<key>.txt`, which only production serves. Rotating the key means renaming the `app/<key>.txt` route folder along with `features/public-pages/indexnow-key.ts`.

A push to `main` starts this release when it touches a path in the workflow's filter: everything the website, its PWA (`apps/deskohub-mobile/**`) and the backend image are built from. `apps/deskohub-workspace/scripts/production-release-paths.repository-wide.test.ts` reads those files from Turbo's build plan and the Dockerfile, and fails when the filter misses one. When a build starts to read a file outside its package, declare it in that task's Turbo `inputs`; the test can't see an undeclared read in code.

The mobile app's over-the-air update and store build for a commit wait for this release: `mobile-ota.yml` runs when this workflow ends, `mobile-release.yml` refuses a tag until then, and both read the `cutover` job's success as proof that the commit is live. Rules, manual rollback and emergency publishing are in the `deskohub-mobile-release` skill's OTA updates reference.

After a committed cutover, the `move-campaign-texts` job runs `apps/deskohub-workspace/scripts/move-campaign-texts.ts` against the production database. It moves campaigns that still hold their own text to the Email Library. Workspace CI runs the same generate and move steps directly after a clean install, so keep the two workflows alike. A green job means none is left, and its notice gives the counts. It runs after the cutover because the release that would be restored must be able to send what it writes. It never runs for a release that is still unverified, so once someone confirms one by hand, start this workflow again from `main` or let the next release run the job. A failure of the job itself leaves the release live and the campaigns sending as before: fix the cause named in the log, then use "Re-run failed jobs", or let the next release run it.

### Backend settings the release requires

`productionBackendSettings` (`packages/workspace-infrastructure/src/config/production-backend-settings.ts`) lists every setting the Cloud Run backend reads and how production supplies it: from the deploy job, the stack, the image or Cloud Run, or deliberately not at all, with the reason. The first step of `gcp-baseline` runs `scripts/production-stack-config.ts`, which stops the release before anything is built, migrated or deployed when a required one is missing. Its error names the setting, the `workspace-gcp-production` GitHub variable to set, and what breaks without it. Restores build the same config, so keep those variables set while a rollback may be needed.

`apps/deskohub-workspace-api/src/production-settings.test.ts` compares the list with the settings read by the code the production image runs, in both directions. The scan knows only `process.env.NAME`, `Config.String("NAME")` and its siblings, and `readEnvSchema(schema)`. It reports any other mention of `process`, `Config`, `ConfigProvider` or `readEnvSchema` with its file and line, including an alias, a destructured or computed member, and a renamed or namespaced import. Rewrite such code in a known form rather than extend the scan. To hand configuration to later work, use `inheritedConfiguration` (`packages/workspace-backend/src/shared/env/inherited-configuration.ts`).

When the comparison fails on a new setting:

1. Classify the setting in the list. Mark it `optional` only when production works as intended without it, and say what is lost.
2. When the deploy job supplies it, bind it in `scripts/production-stack-config.ts` (a secret with its consumers, or a plain variable), add the plain variable to `BackendPlainEnvironment`, and pass it in the deploy workflow's `gcp-env`.
3. Have the owner create the secret and set the GitHub variable before merging. Merging a required setting without its variable stops the next release.

Never give a production, development or sandbox service a setting whose name starts with `WORKSPACE_PREVIEW_`. It doesn't start, and its log names the setting. The API's candidate then never becomes ready, so the release stops before traffic moves. The production settings tests fail first if the stack, the image or the deploy workflow adds such a name.

The test doesn't check which service gets a secret: `consumers` must cover every service whose routes read it.

Don't add database branch swapping unless the user asks for it. Don't put migrations in the Vercel build.

Old and new functions overlap during a rollout. When a schema change would break queries, mutations, constraints, or decoded data in the previous deployment, ship an expand, backfill, and compatibility release that keeps both representations in sync. Rename or drop the old representation only in a later release, after the compatibility version is fully deployed.

Skew Protection (12-hour max age from deployment creation) keeps browsers that loaded an older deployment calling its Server Actions. Don't hold a merge for it. A stale tab that hits an incompatible Server Action sees an error and retries.

Vercel queue messages stay pinned to the deployment that published them, and that older code can consume them until they're acknowledged or expire. Late-payment recovery messages are retained for seven days. Before a release that older consumers can't tolerate, check what each topic's consumer writes and whether undelivered messages from older deployments remain.

Email automation work units (`workspace-email-automation-unit`) ship consumer first. Each deployment compiles in a list of the unit kinds it can run, and it claims, promotes and reaps only those kinds. A message for an unknown kind is acknowledged without being claimed, and a deployment that supports the kind re-sends the unit. Add a kind's handler before any code plans that kind. Once automated campaigns exist, never instant-roll back past the release that added the automation schema and the unit consumer. Older code can't decode automated campaigns, shows automated sends as one-off sends, and can't run newer unit kinds.

Don't add a custom Vercel Ignored Build Step for documentation-, test-, CI-, or E2E-only changes. Rely on Vercel's automatic affected-project skipping.

## Old Nexi event ID column

The application reads and writes only `provider_event_id` on `webhook_events`. The database still keeps `event_id`, the column Nexi events had first, for older releases:

- `webhook_events_event_id_unique` is the conflict target of the oldest writers.
- `webhook_events_nexi_event_id_mirror` fills whichever of the two columns a Nexi insert leaves out, and takes a transaction advisory lock per event so both conflict targets can coexist.
- `webhook_events_legacy_event_id_check` keeps the two equal.

Only `db/schema/migration-schema.ts`, which drizzle-kit reads, declares the column and its check, so `db:generate` doesn't drop them. A release that still declares the column in `webhookEvents` names it in every insert, read and returning clause, so dropping it breaks that release. Drop the trigger, its function and the column in a later release, once no such deployment can serve, be rolled back to, or consume a queued message. `db/schema/nexi-webhook-event-id-migration.postgres.test.ts` runs the repository with and without the column.

## Migrate protected preview databases

The Neon/Vercel integration creates and deletes Workspace preview branches for the PR lifecycle. Keep its automatic obsolete-branch deletion on. E2E and other repository workflows must not expire or delete integration-owned branches.

The integration removes a preview database only after its Git branch is gone, and only when the next preview deployment of any branch starts. A production deployment doesn't trigger it. Expect minutes on a busy day and hours on a quiet one, so a database that outlives its branch isn't yet a fault.

GitHub deletes the branch of a PR it marks as merged. `.github/workflows/close-merged-pull-requests.yml` covers PRs that reached `main` through another PR, such as a combined release: after each push to `main` it points open PRs based on such a branch at `main`, deletes the branch at the exact commit it checked, then closes the PR and comments. It never touches Neon. `scripts/close-merged-pull-requests.ts` holds the rules. When you change them, keep these properties:

- Skip a PR that has an unmerged commit, or that merged nothing of its own: a new, empty or force-pushed PR can also be fully in `main`.
- Skip `main`, `e2e/nightly`, release-please, protected and fork branches. Add any new long-lived branch that is normally fully in `main` to `isKeptBranch`.
- Delete the branch before closing its PR, so a push during the check leaves the PR open.

Preview what it would do from an up-to-date clone with `DRY_RUN=1 GITHUB_REPOSITORY=Deskohub/deskohub-site GH_TOKEN="$(gh auth token)" bun scripts/close-merged-pull-requests.ts`.

`.github/workflows/check-preview-databases.yml` covers branches without an open PR. Once a day it deletes the ones fully in `main` that haven't changed for a day, by the same `isKeptBranch` and exact-commit rules. It also keeps one issue, labelled `preview-databases`, open while something needs a person, and closes it when nothing does:

- A branch with a database and unmerged work, no open PR and no push for 7 days. It never deletes these.
- A database whose branch has been gone for 2 days, which means the integration's own deletion failed.
- More than 20 databases, including production and any made by hand, which it otherwise ignores.

It only reads from Neon, and it recognises its issue by the label, the bot author and a hidden marker in the description. If it can't check something, it keeps what it listed before and the run fails. `scripts/check-preview-databases.ts` holds the rules. To preview a run, dispatch the workflow: `dry_run` is on by default.

The PR's implementer owns its Neon preview and has standing authorization to manage it. When a regenerated migration replaces one already applied there, confirm the branch ID matches the open PR's non-primary `preview/<internal-head-ref>` branch. Wait for any active E2E lease on the branch to release, then reset it to its parent. The reset discards preview-local changes. Verify the stale schema is gone, then migrate and test the new revision through Workspace E2E.

`.github/workflows/workspace-e2e.yml` migrates each preview before E2E. When you change that flow, keep these properties:

- Wait for the exact immutable Git preview to report success.
- Resolve its non-primary `preview/<internal-head-ref>` branch. Fail closed when the branch-to-PR mapping is missing or ambiguous. Never fall back to production or shared development.
- Get direct and pooled URLs with pinned `neonctl`, mask both immediately, and migrate with the direct URL.

Preview reports Ready before migration runs. That's acceptable only while builds don't touch the database. A schema-breaking change must stay compatible with that order or add a preview-only migration step that runs before the runtime starts.
