# Workspace protected-preview E2E

## Contents

- [How a run reaches a preview](#how-a-run-reaches-a-preview)
- [Nightly run](#nightly-run)
- [Run E2E](#run-e2e)
- [Environment contracts](#environment-contracts)
- [Preview database](#preview-database)
- [Protection and callbacks](#protection-and-callbacks)
- [CI workflow rules](#ci-workflow-rules)
- [Verify a change](#verify-a-change)

## How a run reaches a preview

`.github/workflows/workspace-e2e.yml` runs on the Vercel `repository_dispatch` events for the Workspace project's Preview environment:

1. Vercel builds the protected Git preview, and the Neon integration creates its database branch.
2. On `vercel.deployment.success`, the `resolve-target` job checks the project, environment, SHA, PR, URL, and the PR description's required `## E2E flows` section. It accepts only an open, internal, non-draft, non-Dependabot PR whose head is the target SHA, and resolves that PR before it checks the preview.
3. If `## E2E flows` is missing, empty, unknown, or mixes `all`/`none` with other flows, `resolve-target` fails closed and `publish-status-without-run` posts a failing `Workspace E2E` status. If it declares `none` (and the Vercel deployment succeeded or skipped), `test-e2e` is skipped with no shard lease and `Workspace E2E` passes as `Protected preview E2E skipped [flows: none]`.
4. Otherwise `test-e2e` leases a date shard and resolves the preview's Neon branch. It installs dependencies, migrates the branch, validates Dotypos capacity, and installs WebKit when `webkit` or `all` is selected or the checked-out commit predates `apps/deskohub-workspace/e2e/flows.ts`. It then runs `bun turbo test:e2e --filter=deskohub-workspace` with `WORKSPACE_E2E_FLOWS`.
5. `publish-final-status`, `publish-status-without-run`, and `sync-pr-e2e-flows` all publish `Workspace E2E` through `.github/actions/workspace-e2e-flows/publish-status.mjs`. Before any `success` status, the publisher requires affirmative live evidence of the PR head, valid `## E2E flows`, applicable Vercel preview deployment state (never treating an unreadable deployment as valid), and un-invalidated flow coverage, then performs post-write verification against fresh PR, deployment, and commit-status reads so a concurrent PR edit, validation failure, deployment failure, or active rerun cannot be left overwritten by a stale green status. Failed runs on the current head always record their actual run failure in commit-status history first and then reconcile against the live PR selection (for example `none` on a valid preview). If a run passed only a subset of the currently requested flows, `publish-final-status` publishes a `failure` status (`Protected preview E2E partial; more flows required`) that records the passed flows while keeping merge blocked.

`.github/workflows/workspace-e2e-pr-sync.yml` runs on `pull_request_target` (by default on `opened`, `edited`, `reopened`, `ready_for_review`, `synchronize`) without checking out PR code. Its `validate-pr-e2e-flows` job checks `## E2E flows` for every open PR (including drafts, forks, Dependabot, and `synchronize` pushes) with minimal permissions (`contents: read`, `pull-requests: read`, `statuses: write`), failing `Workspace E2E` when invalid and never posting `success` for ineligible PRs. Its `sync-pr-e2e-flows` job normally runs on non-`synchronize` events for eligible internal non-draft PRs, gives a failed or unreadable preview deployment precedence over every flow selection, keeps active reruns pending instead of restoring older passes, preserves same-tree provenance when restoring carried coverage (including genuine partial passes on same-tree commits), and when a PR edit adds flows not yet covered on a built preview, immediately marks `Workspace E2E` failed and dispatches `workspace-e2e.yml` for only the missing real-run flows. When Vercel skipped building a preview for that SHA and no identical-tree commit covers the added flows, `Workspace E2E` fails asking to deploy its Workspace preview (CI holds no Vercel deploy credentials per `SKILL.md`; once Vercel builds that exact SHA, its `vercel.deployment.success` dispatch runs the requested flows automatically). Flow definitions, PR-body parsing, status encoding, and CAS status reconciliation live in `.github/actions/workspace-e2e-flows/{flows.mjs,cli.mjs,publish-status.mjs}` and `apps/deskohub-workspace/e2e/flows.ts`.

Valid `## E2E flows` values: `all`, `none`, or bullet items from `checkout-cowork`, `checkout-meeting-room`, `checkout-office`, `checkout-table`, `payments`, `discounts`, `referrals`, `agent-booking`, `account`, `admin`, `email-campaigns`, `access-codes`, `public-site`, `webkit`. Scheduled nightly runs in `workspace-e2e-nightly.yml` always execute `all` plus nightly cases.

A `Workspace E2E` success means E2E ran against that commit's code. For a deployment E2E doesn't run against, `resolve-target` checks the exact-SHA deployment status, decides the status in `Decide status without an E2E run`, and `publish-status-without-run` publishes it:

- `vercel.deployment.failed`: failure, asking for a fix or redeploy.
- `vercel.deployment.skipped`: Vercel compares a commit only with its parent, so a skip after a failed, unreported, or multi-commit push says nothing about tested code. The step reuses the result of the nearest other PR commit with the identical Git tree whose status a real run published (running, passed, or failed). A status an earlier skip carried forward doesn't count. A passed run becomes success, a failed run failure, and a run still in progress a failure that asks for a rerun of this check. With no such commit, the status is failure until a Workspace preview of that exact SHA builds in Vercel; its success event then runs E2E.

Once the target SHA is an eligible PR head, every outcome publishes a `Workspace E2E` status. When `resolve-target` fails after that, for example because GitHub has no deployment record matching the preview yet or the head is missing from the PR's commit list (GitHub lists at most 250), `publish-status-without-run` publishes a failure whose description says how to recover, usually by re-running the failed jobs. Statuses for skipped commits trust a run's description from `github-actions[bot]`. Any workflow allowed to write statuses could forge one, but it could as well post a passing `Workspace E2E` directly, so this trusts no more than the required status does.

Only `test-e2e` has a concurrency group, keyed by PR and SHA with `cancel-in-progress`, so only a duplicate run for the same SHA cancels another. Runs for different SHAs never cancel each other: a run can resolve its SHA as the head, stall, and reach `test-e2e` after a newer head's run started, and a group keyed by PR alone would then let it cancel the newer run. A superseded run stops itself instead, since every SHA of a PR shares its Neon preview branch:

- Before it leases a shard or migrates, `test-e2e` checks that its SHA is still the PR head. If it isn't, the job waits for the run to be cancelled.
- The date shard lease also holds the branch's preview database exclusively, from before the migration until the release step at the end of `test-e2e`. Cancellation is asynchronous, so a newer head's run waits in the allocator until the older run releases the lease or GitHub reports its attempt completed. A run waiting for its branch doesn't hold back other PRs. See [lease rules](suite-orchestration.md#date-shards-and-the-coordination-database).
- After the lease, `test-e2e` checks the head again. A run superseded while it waited fails at once, so its release step frees the database for the newer head's run.
- `cancel-superseded-run` runs beside `test-e2e`, polls the PR head, and cancels its own run once the head moves. It holds `actions: write`, so `test-e2e`, which runs exact-SHA code, doesn't. It doesn't rerun with "Re-run failed jobs", so a rerun attempt stops only at the start check.
- `publish-final-status` publishes a failed run's status as `Superseded by a newer PR head before E2E finished` when its SHA is no longer the head. Statuses are per SHA, so this never touches the newer head's status. A skip reusing a same-tree commit's result passes over such a run.

Never add a workflow-level group: it would cancel at scheduling time, before eligibility is known. Never infer a skip from changed paths or reuse an older preview.

The target is always the immutable `.vercel.app` deployment origin for the exact SHA, taken from the dispatch payload. Never scrape the Vercel PR comment or use a branch alias or custom domain.

### On-demand preview mode

The repository variable `WORKSPACE_PREVIEW_MODE` switches PR sync to on-demand previews only when it is exactly `on-demand`. It is off by default until rollout. Any other value, including unset, keeps the behaviour above. Nothing in this mode provisions a preview yet: it resolves preview requests (below), and provisioning them is a later increment.

In on-demand mode `sync-pr-e2e-flows` also runs on `synchronize` and on adding or removing the `workspace-preview` label (other labels are ignored, and in default mode label events skip both jobs). It reads the exact head's deployments in the Workspace Preview environment:

- An affirmative, readable, empty list means the head has no Workspace preview. A failed or unparseable lookup posts the unverified-deployment failure. A deployment record of any kind, including one without statuses or one from another creator, still counts as pending, never as missing.
- `none` without the `workspace-preview` label passes as `Protected preview E2E skipped [flows: none]` only when the PR isn't the backend pilot and doesn't need its proof, and head history holds no active, partial or failed run and no failure other than mutable metadata, lookup, race, or earlier on-demand failures.
- The label (including the label a `labeled` event names when GitHub serves the PR before it appears) fails `Workspace E2E` until the preview is deployed. A malformed label list fails as unverified PR state.
- Selected flows or `all` fail `Workspace E2E` until the preview is deployed, which revokes an earlier green such as a `none` skip.
- Sync replaces an earlier `none` success with a pending status when it sees a deployment building, including on a push or a change to the label or flows. Vercel deployment events handle the completed build. If one appears while sync publishes its skip, post-write verification replaces the skip with `Waiting for Vercel preview to resolve E2E`.

#### Preview requests

In on-demand mode the `request-workspace-preview` job of PR sync dispatches `.github/workflows/workspace-preview-request.yml` on protected `main`, passing only the PR number and the head SHA it read. `.github/actions/workspace-e2e-flows/preview-request.mjs` holds both sides:

- `dispatch` (PR sync, `actions: write`) checks live demand on every eligible event in the PR concurrency group. A title edit or a label removal can replace a pending push, so it must still request the latest head if flows or the remaining label require it. Unrelated labels use a separate group and skip validation.
- `resolve` (request workflow, `contents: read`, `pull-requests: read`, no secrets, main's resolver only) first requires `workflow_dispatch` of that exact workflow file on protected `main` in this repository and owner, the exact `on-demand` mode, and well-formed inputs. It then reads the PR until two consecutive reads agree (at most three) and accepts only an open, internal, non-draft, non-Dependabot PR on `main`, by repository and owner ID, whose head is still the requested SHA, with valid `## E2E flows` and demand: selected flows or `all`, or `none` with the label. `none` alone, invalid flows, a moved head, or a closed, draft, fork or other-base PR give `accepted=false` with a reason and a green run; an unreadable PR, a malformed label list that decides demand, or a PR still changing fails the run.
- An accepted run's job outputs carry the `workspace-preview-request/v1` JSON in `request`, plus `request_id` (`pr-<n>-<sha>`), `environment_key` (`pr-<n>`), `environment_id`, `image_tag`, `flows`, and `run_e2e`. The identity never includes flows or the label, so edits on one head never ask for a second build. The concurrency group per PR coalesces pending requests, and different PRs never wait on each other.
- `request.environment` is the PR's desired environment from `packages/workspace-cloud-run/src/preview-environment.mjs`, which `resolve` loads dynamically. The request workflow's sparse checkout therefore includes `packages/workspace-cloud-run/src`. `dispatch` and `publish-status.mjs` never load it, so their checkouts stay as they are. Keep that module free of package imports.

Keep dispatch inputs in `env`, never in `run`, and keep the resolver free of provider writes; the provisioning stage owns deployments and E2E dispatch. Cover a change in `apps/deskohub-workspace/scripts/workspace-preview-request-workflow.test.ts`.

#### Per-PR environment identity

Each PR owns a disjoint set of sandbox resources named `wp-<repo>-<pr>-<suffix>`. `<repo>` is six hex characters of the repository ID's hash. No pilot, nightly, production or other sandbox resource starts with `wp-`. They all start with `workspace-`, including the occupied `workspace-api-preview` and the pilot's `workspace-api-pilot`. The following names are per PR:

- Cloud Run services: `-api`, `-tasks` and `-scheduler`, sized so a revision-tagged host fits one DNS label at a nine-digit PR number.
- Runtime and invoker service accounts: `-api`, `-worker`, `-front-inv`, `-tasks-inv` and `-sched-inv`.
- One queue per Cloud Tasks topic.
- Secrets: `previewEnvironmentSecretId(id, purpose)`. Cleanup may match the `secret_prefix`, which never matches another PR's names.
- Alchemy state: stack `DeskohubWorkspacePreviewEnvironment`, stage = environment ID, in bucket `deskohub-workspace-sandbox-preview-environments-state`.
- Images: `workspace-preview-environments/backend` tagged `<environment ID>-<head SHA>`.

Separate state and images keep these environments away from the pilot's.

The version (`image_tag`, `revision_tag`) depends on the environment and head SHA only. Another PR at the same SHA gets its own image. The live head ref decides the branch lease, the Vercel Git branch and the integration-owned Neon branch `preview/<head ref>`. Repository automation never creates or deletes that Neon branch.

The state bucket, image repository, accounts, queues and secrets do not exist yet. Provisioning them and the grants is a later stage and needs approval. A request is not an approval.

The resolver reserves `main` and `e2e/nightly`. The inventory must verify the image commit label against the full requested SHA before reuse.

#### Reconcile before acting

A later approved stage must reread the live PR with `revalidatePreviewRequest(env, request)` from `preview-request.mjs`, then call `planPreviewEnvironment({ requested, live, inventory })` from `packages/workspace-cloud-run/src/preview-environment-plan.mjs`. The plan recomputes the desired identity from the live read and refuses a request whose `environment` differs. It takes evidence only from `inventory.observe(desired)`. Each entry is `present` with a value, `absent` or `unknown`. Only an explicit `absent` counts as absence. A missing, malformed or unknown entry refuses.

- `stop`: the PR closed, demand was withdrawn, or the head or head ref moved.
- `refuse`: the live read, the inventory or any entry is unreadable, foreign, or inconsistent. Foreign means another environment's labels, a database the integration does not own, or a build of another environment. Inconsistent means a commit label that disagrees with the revision, another Neon branch name or another Git ref.
- `wait`: a build of this environment is in flight (same head: never build twice; older head: one writer at a time), the integration-owned deployment or database is not ready at the head, or a proposed change must wait for pending queue work.
- `reuse`: all three services are ready at the head on the head's image, bound to the head's deployment, Neon branch and branch tag, with matching ownership labels. Every required queue must be present, owned and safe. Pending tasks may continue on an exact retry that changes nothing.
- `provision`: own resources are absent or stale. `build_image` is false when the head's image already exists. `requires_approval` is always true; the plan never approves.

Without an inventory the plan refuses with `no-authoritative-inventory`; it never infers absence. Cover changes in `packages/workspace-cloud-run/src/preview-environment{,-plan}.test.ts`.

#### Provider inventory

`previewProviderInventory({ approvals, credentials, sandboxAccessToken, buildWorkflowId, request })` in `.github/actions/workspace-backend-preview/provider-inventory.mjs` checks the frontend, database and sandbox metadata without changing resources. It runs the pilot's `verifyVercel` and `verifyNeon` from `target.mjs`, so a change to either applies to both. Never relax a pilot check to suit the inventory.

- `approvals` holds one trusted approval per PR. Each binds `repository_id`, `pr_number`, `head_sha`, `head_ref`, the exact `vercel_deployment_id`, and the integration-owned `neon_project_id` and `neon_branch_id`. The caller takes approvals from trusted approval state, never from a request, PR text or PR code. The inventory snapshots approvals when it is created.
- The inventory selects the approval from the planner's `desired`, which comes from the live PR. With no approval it reports `no-approval`, never the global pilot variables. Two approvals of a PR, or a deployment or branch approved for two PRs, report `approval-ambiguous`. An approval for another head or head ref reports `approval-stale`, and a malformed set reports `approval-invalid`. In each case no provider is read.
- `credentials` supplies only `GH_TOKEN`, the Vercel integration client and `NEON_API_KEY`. The inventory reads no other caller env, so `PILOT_PR_NUMBER`, `APPROVED_NEON_BRANCH_ID` and `NEON_PROJECT_ID` there are ignored.
- The frontend is present only for the exact READY, protected, immutable Git preview at the head with a current successful GitHub deployment record. The database is present only for the approved branch in the approved project with the name `preview/<head ref>`. That branch must be neither default nor primary, have a parent and have exactly one read-write endpoint. `integration_owned` rests on the approved project and branch ID, never on the name alone. Evidence carries IDs only, never an origin, host or connection value.
- Any verifier failure is `unknown` (`vercel-unverified`, `neon-unverified`) with a fixed reason, never `absent`. So this inventory never yields `frontend-pending` or `database-pending`.
- Pass the sandbox access token separately. Only after both integrations verify does the adapter use it to inspect this PR’s Cloud Run services, image and Cloud Tasks queues in `deskohub-workspace-sandbox` in `europe-west1`. Without it those entries remain unknown. The adapter rebuilds the desired identity before reading any provider and rejects altered resource names.
- Route all default traffic to a single explicit revision named `<service>-c-<first 16 commit characters>` and give that revision the matching tag. The service and revision must agree on PR ownership and the full commit. The reader checks readiness, the pinned image digest, the PR runtime account, scoped and versioned secret references, and the serving container’s role, stage, commit, deployment, Neon branch and branch tag. Each service needs a direct unconditional `roles/run.invoker` grant for its own PR account. Use `-front-inv` for the API, `-tasks-inv` for the tasks worker and `-sched-inv` for the scheduler worker. A missing grant prevents reuse. Any other member of that role, including the shared pilot identity or another account from the same PR, blocks planning. This check covers the direct service binding only. Before activation, verify effective IAM, prove that only the matching protected frontend can assume its invoker identity and test actual invocation and cross-PR denial.
- Publish a single Linux AMD64 Docker v2 or OCI image with the environment, repository, PR and full commit labels in its image config. The reader hashes the manifest at the exact PR and commit tag, verifies the config size and digest, then reads the tag again to catch a move. It never downloads layers. An index, redirect, missing digest header, wrong platform or mismatched label leaves the image unknown. Only a registry 404 containing exclusively `MANIFEST_UNKNOWN` errors counts as an absent tag. Verify the registry returns the config directly before relying on live reuse.
- Verify each queue against its exact Cloud Tasks resource name and the PR’s own Alchemy stage in the preview state bucket. A name alone never establishes ownership. An interrupted or mismatched state row, an unrecorded existing queue, or an inaccessible bucket blocks the plan. Treat a queue as absent only when both the queue and its state row are confirmed absent. Missing queues require provisioning even when the services are current.
- Declare each queue at the top level using the logical ID in `previewQueueLogicalIds` from `queue-inventory.mjs`, with explicit region and queue ID. Read the object at the generation returned by the exact-prefix listing and check the generation again after inspection. A successful empty listing proves the row is absent. A missing bucket does not. The reader checks the Alchemy stage lease before and after the inventory.
- Use only per-task targets. Grant enqueue to the worker for automation, the API for hold cleanup and both for cache invalidation, fulfillment and recovery. Each publisher must be able to act as the PR’s tasks invoker. Only the Cloud Tasks service agent may mint its tokens through the direct token creator grant. The hold cleanup retry duration is one hour.
- Check queue routing, state and direct grants before inspecting pending work. Never inspect tasks on a shared or unverified queue. Any pending task blocks changes across the environment, including replacing an image or rebinding a database. Stop publishers and repeat the drain check under the branch lease immediately before a change or teardown. A read-only observation cannot prevent a later enqueue. Never purge tasks or delete an integration-owned Neon branch.
- Keep activation blocked until the protected decision source, isolated writer permissions, verified coordinator connection, controller wiring, effective IAM and frontend invocation checks exist. Verify the queue checks and lifecycle against live sandbox state before relying on reuse.

#### Check pending work before closure

Before merging, closing or deleting a preview branch, stop new publishers and run `inspectPreviewDrain` from the protected controller with the same dispatch and read credentials described below. Keep the Git branch and database available while tasks finish. This diagnostic applies even when the preview label or E2E selection has been removed. No workflow invokes it yet.

- Require the exact approved open PR to be the only open PR on its branch. Repeat the GitHub identity check around the inspection. Verify the acquired lease, active run, approval generation, idle build and both queue samples. The approved Neon branch must still be present. No post-close resource scan runs here.
- Wait on `build-owned` or `queue-draining`. Investigate any unknown result and escalate `database-retired-with-work` immediately. Never purge the queues to obtain a quiet sample.
- An `observed` result with `no-pending-tasks` describes only the samples. It cannot stop publishers, prevent a new enqueue, authorize closure or guarantee that the Neon integration will wait. Before activation, enforce the publisher stop and drain across every closure path, including a manual close, and verify integration timing. Repeat the closed inspection after the PR closes.

#### Inspect a closed preview

Use `inspectClosedPreview` in `closure-controller.mjs` only for read-only diagnostics from the protected preview request workflow on main. Supply the exact PR and head SHA in the dispatch environment, protected workflow ID and Neon project, separate approval and sandbox read tokens, provider credentials, an explicit HTTP transport and the dedicated coordinator connector. Never run PR code here. No workflow invokes this controller yet.

- Resolve the branch from the complete approval record. Never supply a branch from a close event as proof of ownership. Pin the record and generation through `observePreviewClosure`. Require the same active first attempt and acquired coordinator lease before and after the observation. Discard results on lost authority, except for a pending-work alert which still needs investigation. These checks sample the lease and do not acquire, renew or release it. They grant no authority to write or delete.

- Check both merge and close without merge while the Git branch remains. Require the exact closed internal PR on main and no open PR using its head branch. Repeat these checks around the inventory. Missing approval, an unapproved last push, a reopened PR or a reused branch needs investigation.
- Read the approved branch ID from the complete approval record. Confirm absence only when the full Neon project listing contains neither the exact name nor the ID and the branch lookup returns a branch-specific JSON 404. Treat a rename, another branch with the same name, pagination beyond the reader limit or conflicting evidence as unknown. Validate the response shape against live sandbox data before rollout.
- Inspect owned queues on both sides of the Neon read. Recheck the approval and build records. A build owner, pending tasks or a remaining branch means wait. An unknown result blocks progress. If work appears only before the absence check, repeat the inventory. Investigate `database-retired-with-work` immediately when tasks are observed after confirmed absence. Preserve the queues and state for recovery.
- Once the build is idle, queues are quiet and Neon absence is confirmed, list Cloud Run, service account and secret metadata in the sandbox. Never read secret versions, account keys or service environment variables. Recheck the branch, queues, approval, closure and build after the scan. Discard the result if any binding changed.
- Read the sandbox project policy with `getIamPolicy` and inspect direct service account memberships, including deleted principals. A remaining binding blocks a clean result even if the account is gone. The `projectGrants` field excludes inherited access, group expansion and resource policies. Validate effective access separately.
- Inspect `imageTags` across every head of the PR in the dedicated backend package. A missing or unreadable listing leaves the result unknown. Absence of matching tags cannot rule out untagged images or establish which digests are unreferenced. Before activation, verify a cleanup strategy compatible with immutable publication and shared digest references. Never relax tag immutability during a cleanup run.
- Supply the protected Vercel installation credentials as `vercelCredentials`. Verify Workspace project access and preview protection before and after checking the approved deployment ID and listing the exact branch across all heads and states. Treat `deployments-remain` as a reason to wait. Require both a deployment-specific not-found response and a confirmed empty listing for absence. Missing access, ambiguous errors or contradictory evidence give `deployments-unverified`. Check the actual branch filter, empty pagination, error shapes and installation visibility before rollout. A branch match never proves that a deployment belongs to this PR.
- Treat `sandbox-resources-remain` as a reason to wait. Inspect the `residue` fields to distinguish existing empty queues from missing queues and identify which resource groups remain. A prefix match alone never proves ownership. Treat `sandbox-unverified` as incomplete evidence even if other groups are absent. Check list permissions, provider response shapes and pagination before rollout. The scan stops after 50 pages per listing.
- An `observed` result covers only the resources the reader could inspect. It never authorizes deletion or completes teardown. Check Vercel branch settings without reading variable values, remaining IAM policies, image references, retained or deleted resources and state separately. Before activation, prove that publishers can stop and workers can drain under the branch lease before the integration retires the database. Verify removal of per-PR resources separately and retain the evidence needed for retries. Never delete the integration-owned branch from repository automation.

#### Check who owns a build

The pilot builds an image archive on a GitHub runner before acquiring the branch lease. The on-demand request workflow currently only resolves demand. Neither the branch lease nor a list of request runs proves an environment is idle.

Supply the numeric ID of `workspace-preview-request.yml` as a decimal string in `buildWorkflowId` from trusted configuration only after the workflow enforces the claim protocol below. Leave it unset today. Missing configuration, a missing object or unreadable evidence blocks planning. No workflow creates records or starts per-PR builds yet.

Each environment has one `workspace-preview-build/v1` record at `preview-builds/v1/<environment_id>.json` in the sandbox state bucket, outside Alchemy’s stack. It binds the repository ID, PR number, environment and workflow ID. Only a trusted controller on protected main may write it. The PR build job must have no access to the controller’s credentials.

1. Initialize an idle record with `owner: null` only after verifying no other builder can publish to this environment. Use a create-only precondition. Never recreate a lost record automatically.
2. The reader verifies the bucket project and pins each read to the live object generation. The generation must stay unchanged across sandbox inspection. A claim binds the PR head to the controller’s main SHA, run ID and attempt. GitHub’s attempt and current run must agree on identity and state. A running build blocks changes even after a push. A finished run with an unreleased claim still blocks. Do not recover from a timeout, rerun or missing run by assuming idle.
3. Before any future build, revalidate approval, head and demand under the branch lease. Claim the idle record with `ifGenerationMatch` set to the plan’s `build_generation`. On conflict discard the entire plan and read again. Keep the claim through publication and verification. Reserve publication by advancing the owned generation once. Release only that replacement generation with another conditional write. Recovery needs an independent check that the owner ended, no replacement attempt can publish and the image inventory is current.

#### Read controller authority

On protected main, `createPreviewBuildController` in `preview-build-controller.mjs` binds one dispatch to the reviewed request, workflow ID, controller credentials, HTTP transport, live PR reader and trusted Crane path. It exposes `claim()`, `beforeBuild(receipt)` and `publish(receipt, upload)`. Keep receipts on trusted main. The factory binds these additional read dependencies itself and ignores replacement approval and lease callbacks.

- Supply `connectCoordinator` to the approval, build and closure controllers. Each binds `createLeaseReader` internally and ignores caller-supplied query or lease callbacks. Each call to `connectCoordinator` must open a fresh, dedicated node-postgres client on the trusted E2E coordinator primary. Require a verified server identity, bounded connection and query timeouts and a role with only the required reads. The connector must handle client error events until handoff, including during identity checks, and clean up failed connections. Never reuse the allocator URL, an app database or a pooled transaction. The adapter starts a read-only transaction, sets a five-second statement timeout, refuses replicas, runs the fixed lease lookup, rolls back and disconnects. Any failure discards the evidence. A primary check alone cannot establish the coordinator's identity.
- CI sets `WORKSPACE_PREVIEW_TEST_PG_PORT` for the backend preview tests. For local verification, use only a disposable loopback PostgreSQL service with the synthetic Workspace CI credentials. The lease integration test applies the coordinator migrations in a new temporary database and removes it afterwards. It skips when the port is unset.
- Return node-postgres rows with smallints as numbers and booleans as booleans. `branch-lease.mjs` looks up the acquired shard in the existing pool for the exact branch. A queued request cannot authorize work. The authority check compares the owner with this repository, run and attempt. The reader neither acquires nor extends a lease.
- Supply `approvalAccessToken` for read-only access to the sandbox bucket metadata and the single object `preview-approvals/v1/1015951989.json` in `previewEnvironmentState.bucket`. Keep write access to this object separate from the controller, including the identity that writes build records. Verify effective IAM before activation.
- The complete JSON object contains only `schema` (`workspace-preview-approvals/v1`), `repository_id` (string `1015951989`) and `approvals` (an array). Each row has exactly the seven string fields listed under provider inventory. Replace an outdated row when approving a new head. Never share a PR number, Git branch, deployment or Neon project and branch pair between rows. The reader checks the bucket project number, pins the read to the current object generation and rejects the whole set on malformed or conflicting rows. A missing object grants nothing.
- These bindings supplement the existing human environment approval. The reader does not establish who wrote the object. No approval store, writer, database connection or workflow is provisioned here. Before activation, verify the writer and its permissions, live lease and approval reads, and how to stop work on revocation. A fresh read cannot lock either source across a later storage or registry operation.

#### Record a reviewed provider binding

Use separate protected main jobs for preparation and recording. No workflow currently invokes either job.

1. Before requesting review, call `prepareDiscoveredApproval` in `approval-controller.mjs` with the read-only approval identity. Give both jobs the same `neonProjectId` from protected configuration, the integration credentials and an HTTP transport. The reader discovers the Vercel deployment ID and Neon branch ID from provider metadata. Never take these identifiers from a candidate, PR text, dispatch input or a prior approval. The controller checks the active first attempt, acquired lease and live request, tests the proposed replacement against the full approval set, verifies both integrations and rechecks the IDs, record generation, run, lease and demand. Refusal produces no proposal.
2. On `prepared`, show the plain-text `summary` privately to the reviewer in that run. Preserve `output` byte for byte as a protected job output. Pass it as data through the runner without shell interpolation. Keep both out of public logs and candidate jobs. Never consume a PR comment or candidate artifact as the handoff.
3. Only the environment-gated writer on main may call `recordPreparedApproval` with that output. It checks canonical encoding, run ID and digest, then supplies the decision to `recordPreviewApproval`. The output itself grants no authority.

Discovery uses the newest Vercel bot deployment for the exact SHA and Workspace preview environment, then the newest bot status for that deployment. A pending or failed redeploy blocks an older success. Verify the immutable origin against Vercel’s protected Git preview for this PR, ref and SHA. Search the configured Neon project for exactly one `preview/<head ref>` across all returned pages. Verify the non-default branch and its unique writer endpoint. Never fetch connection strings or change integration-owned resources during discovery.

The writer repeats discovery before saving. If a deployment or branch has changed since review, prepare a new proposal and request a new review. Separate reads cannot lock the providers. Verify real metadata, pagination, simultaneous PRs and superseded deployments before activation.

The writer needs a dedicated identity. Its `approvalWriterToken` needs bucket metadata reads plus read and conditional replacement access to the approval object. Keep that identity out of build, publication, PR and runtime jobs. The object must already exist. Bootstrap, revocation and cleanup are separate operations.

- The configured reviewer must compare those fields with the intended change and paste the summary’s exact `workspace-preview-v1 sha256:…` line in the **environment approval comment** for `workspace-backend-preview`. A PR comment has no effect. The digest covers all fields in a fixed order. Only [GitHub’s run review history](https://docs.github.com/en/rest/actions/workflow-runs#get-the-review-history-for-a-workflow-run) establishes who approved it. Keep this first-attempt approval isolated from other environment reviews in that run. The writer refuses a missing or ambiguous review, additional text, or a change to the reviewer ID, environment ID or comment during verification. The existing pilot requires no digest.
- The protected handoff implements `readDecision(runId)` and returns only `{ claim, generation, approval }`. The claim identifies the repository, environment, PR head, workflow ID and SHA, run and attempt. The generation is the current approval object's positive decimal generation string. The approval is the proposed seven-string row, including the reviewed Neon project and branch. Never derive this decision from PR text, dispatch inputs, an existing approval or the existence of an environment approval alone.
- The controller checks the named GitHub reviewer, active first attempt, acquired lease and live demand. It verifies the proposed protected Vercel deployment and integration-owned Neon branch, reads the decision again and rechecks authority and demand before saving. Before activation verify trusted provider discovery, the protected job output boundary, the exact comment returned by GitHub and the reviewer experience. A changed proposal requires a fresh review.
- The writer validates the whole set against the reader's branch rules, uniqueness checks and 256 KiB cap. It replaces only this PR's row or adds it. A matching row still requires authorization and a confirming read. A changed set requires a fresh review against the new generation. Never retry a lost response automatically. Confirm the full stored set independently before proceeding after an uncertain write.

No workflow calls the writer. It cannot grant an environment approval, acquire a lease or start a build.

#### Claim and release in the trusted controller

Use `createPreviewBuildController` on protected main with the named reviewer gate on `workspace-backend-preview`. Keep credentials and receipts there. Supply a synchronous `readPr(number)` that reads fresh GitHub metadata and the read dependencies above. The lower-level helpers accept injected callbacks for testing. Workflow jobs must use the controller entry points.

- Call `claim()` under the lease. Only a confirmed missing image and a fresh plan requiring a build can produce a claim. Require `state: "claimed"` and preserve the returned receipt in trusted controller state.
- Call `beforeBuild(receipt)` immediately before starting the isolated build. Require `state: "verified"` and `phase: "build"`. This checks ownership, live demand and approvals again. A checkpoint does not reserve a job. Run each phase once per claim and never automatically retry after an uncertain result.
- Pass only `output` to the fresh isolated runner. This single artifact name binds the PR, head SHA, first attempt and claimed generation. It carries no authority. Use `readBuildHandoff` from trusted main to derive the checkout SHA and fixed arguments. Check out exactly that SHA in `candidate` without persisting credentials. Never source controller or runner code from the candidate checkout.
- Run `buildIsolatedArchive({ output, workspace, directory })` from trusted main on a disposable Linux runner without provider credentials. Use the absolute workspace containing `candidate` and an empty private temporary directory outside it. Build and save the local image only on this runner. On success upload only `image.tar` under the returned `artifact_name` as one immutable artifact. Keep both the tar and the packaged upload within the verifier’s 512 MiB limit. Pass the returned `image_tar_digest` alongside the upload action’s artifact ID and digest. Remove the temporary directory on every exit and discard the runner.
- Treat the uploaded bytes as untrusted. The protected job checks the same run and generation through `download_claimed_image` in `artifact.py`. Never substitute a pilot artifact. Matching digests establish byte identity only. Never load or execute the image on the trusted controller.

#### Publish a claimed image

Keep the branch lease through verification. On protected main, call the controller’s `publish(receipt, upload)` once with the original claim receipt. The controller binds the trusted Crane path and calls `publishUploadedImage` internally. No workflow invokes it yet.

- Pass only the isolated upload’s `artifact_id`, `artifact_digest` and `image_tar_digest` strings in `upload`. The controller binds these to the claim through the Python verifier in a private directory. It supplies the GitHub token through stdin. Use a protected checkout where only the owner can write `artifact.py`. A group-writable checkout fails verification.
- Supply `crane` as an absolute path from a trusted, checksum-verified installation. The controller checks file ownership and permissions. Never accept a tool path or registry destination from the build job. Crane transfers a digest-checked private copy without running candidate code.
- The wrapper binds both adapters to `publishPreviewBuild` and removes the staging directory on every exit. Require `state: "published"` before proceeding. On `cleanup-failed`, stop, report the cleanup failure and inspect the nested `publication` outcome. The image may already be published and the claim released. Never repeat the push to address a cleanup failure.
- The controller checks the sandbox Docker repository and requires immutable tags. It repeats the publish checkpoint after staging, then writes the same owner conditionally against the original generation. Only the winner can use the replacement generation. The original generation remains part of the artifact name.
- After another ownership and policy check, the controller pushes once. It checks policy again and passes the returned digest and replacement receipt to `releasePreviewBuild`. The registry must confirm the same digest, labels and tag before conditional release.
- Treat every refusal as a stop. A provider outage, lost response, changed head, withdrawn request or lost lease can leave the record owned. Never reconstruct a receipt from the current record, retry an uncertain push, or reset ownership on cancellation or in an unconditional cleanup step.

Only the storage generation check is atomic. Until live verification, trusted approval storage, effective IAM and frontend invocation checks are complete, leave the workflow disabled. No automatic recovery or bootstrap path exists.

Cover changes in `provider-inventory.test.mjs` beside it. It runs `revalidatePreviewRequest` and the planner together against synthetic GitHub, Vercel and Neon, and CI runs it with the other `node --test` files in that folder.

#### Plan a backend rollout

Call `createPreviewBuildController(...).planRollout()` on protected main under the same branch lease. Supply the trusted integration project as `neonProjectId`. Use this path both for an existing image and after confirmed publication and release. It accepts no prior plan, digest, candidate configuration or receipt.

- Require `state: "planned"`. The controller checks the named reviewer, live demand, current approval and lease. It checks registry immutability around the inventory, rediscovers the current Vercel deployment and integration-owned Neon branch, and rechecks the idle build generation and controller authority. A missing image requires the normal claim path. Never plan around an outstanding claim.
- Use the digest-qualified `image` and the per-PR service and queue names only within the trusted controller. A `provision` plan lists services to create or update and missing queues to create. A `reuse` plan has no changes. Pending tasks block changes.
- After stopping publishers and before relying on the proposed changes, call `recheckRollout(plan)` on the same controller with the original object. This consumes the comparison even on failure. The controller repeats the full observation and authority checks and compares the result to its private snapshot. Discard the original object and use only a freshly returned `planned` result. A different plan, refusal, lost process or copied plan requires starting again. The comparison covers the planned changes and bindings, not every provider field.
- This is a read-only snapshot. It cannot authorize provider writes, reserve resources or establish readiness for traffic or E2E. No workflow invokes it. Before applying any change, verify effective IAM, frontend invocation, resource ownership and safe drain, and revalidate the plan under the lease. Verify routing and readiness separately before use.

## Nightly run

Nightly cases are too slow for the per-PR gate. They are listed in `workspaceE2ENightlyCaseIds` (`e2e/playwright-checkout/case-catalog.ts`) and run only when `WORKSPACE_E2E_NIGHTLY_CASES=true`; any other run reports them as skipped. The only nightly case is the automation journey, which waits up to one 15-minute engine tick. Don't add a path-based PR gate for it (D38).

Nightly cases run in the serialized `test-nightly-e2e` job. Configure the `workspace-nightly-e2e` GitHub environment to admit only protected `main` and supply the same synthetic E2E secrets and variables used by `workspace-checkout-e2e`. Set `WORKSPACE_NIGHTLY_WIF_PROVIDER` to a sandbox workload identity provider that admits only this environment, repository, branch and workflow. The deployer publishes the exact-SHA image and binds both private workers to the same pinned Secret Manager version of the leased nightly preview database. The E2E service account only needs permission to mint ID tokens for the scheduler invoker.

Before enabling the job, create the sandbox `workspace-nightly-deployer`, `workspace-nightly-e2e`, `workspace-nightly-runtime`, `workspace-nightly-scheduler`, and `workspace-nightly-tasks` service accounts and the dedicated `workspace-nightly-database` and `workspace-nightly-signing` secrets. Pin `NIGHTLY_SIGNING_VERSION` to the version that matches the exact Vercel Preview’s `BETTER_AUTH_SECRETS`. Configure the Dotypos and Calendar secret versions named in `scripts/nightly-workers.ts` under `packages/workspace-infrastructure`, using synthetic preview integrations. Run that script in `plan` mode to read the IAM requirements. The deployer needs access to add a database secret version, push the nightly image, deploy and read the private workers, and configure the nightly queue and service IAM. Under the lease, the workflow disables the prior database role, terminates its sessions, and checks for pending tasks before migrating. It rotates the worker password for the new generation and fences that role before releasing the lease. Cleanup disables that run’s database secret version and discards tasks in the dedicated nightly queue, which stays in place across runs.


Main deploys only to production, and E2E never runs there. The job in `.github/workflows/workspace-e2e-nightly.yml` runs only in the Deskohub source repository (GitHub repository ID `1015951989`), which has the Workspace preview integration. It runs at 02:30 UTC or on a manual dispatch from `main`. A dispatch from any other ref in that repository fails immediately.

1. It points the `e2e/nightly` branch at main's head. Only this workflow moves that branch. Vercel builds a preview when an existing branch moves, even to a commit it already deployed and even with the workflow's `GITHUB_TOKEN`. The first run created the branch at main's head, and Vercel built nothing, not even a skipped deployment. So when the branch is missing, the workflow creates it at main's parent and then moves it to main's head. If the branch is already at main's head with no Vercel deployment of it, the wait runs out: delete the branch and start the workflow again, or let the next run after main moves fix it.
2. It waits up to 40 minutes for Vercel's Git preview of that exact SHA. The Neon integration backs it with the persistent `preview/e2e/nightly` branch, which the E2E run migrates. When the head hasn't moved, it reuses that SHA's existing preview without a build.
3. It dispatches main's `workspace-e2e.yml` with `ref=e2e/nightly` and `include_nightly_cases=true`.

A skipped or failed preview fails the nightly workflow; it never tests another commit's preview. In nightly mode, `resolve-target` accepts no PR. It requires a `workflow_dispatch` whose SHA is both the `e2e/nightly` head and a commit of main. Vercel's own events for the branch are ineligible, even if a PR has that head. GitHub deployment records carry no branch, and the preview database is chosen by branch name. So before the suite starts, `Run checkout E2E` reads the deployment from the Vercel API and refuses one that wasn't built from `e2e/nightly` at the target SHA. It does that in its own script, the only step that holds `WORKSPACE_E2E_VERCEL_TOKEN`. Nightly runs publish no commit status, skip the PR-head checks, and don't run `cancel-superseded-run`. A nightly failure is the failed `Workspace E2E` run in Actions, plus the failed nightly workflow when the preview never came up; the repository has no other alerting.

Nightly cases never run against a PR (D38). `resolve-target` passes `include_nightly_cases` on to the suite only after the nightly-target checks. A dispatch that sets it for any other target fails before it resolves a PR, so that PR's required status is left alone. Change a nightly case on its PR with the colocated tests; the next nightly run covers it on main.

## Run E2E

- **Manual dispatch.** Run the workflow with `sha` (40 characters), `url` (immutable HTTPS deployment URL), and `ref` (internal PR head branch). The same PR guards apply, and the job fails before it allocates or mutates shared state unless GitHub deployment metadata records that URL as a successful Workspace deployment for that SHA. Set `cleanup_stale_e2e_reservations` only for an intentional stale-reservation cleanup (see [suite orchestration](suite-orchestration.md#dotypos-capacity-and-stale-reservations)).
- **Preview payment modes.** Set the Vercel Preview variable `WORKSPACE_PAYMENT_PROVIDER` before building the exact Git SHA. Use `mock` to verify the mock directly or `fallback` to start with Nexi and allow a qualifying checkout to continue with mock in the same run. Set the repository Actions variable `WORKSPACE_E2E_PAYMENT_PROVIDER` to the matching value for automatic runs. For a manual run, use `payment_provider` to override the repository variable. Before the workflow change merges, manually dispatch from the PR branch whose workflow defines the input. Repository dispatch loads the workflow from `main`. [Nexi sandbox restart](nexi-sandbox.md#sandbox-restart)

  ```bash
  gh workflow run workspace-e2e.yml --ref <branch> -f sha=<head> -f url=<immutable preview URL> -f ref=<branch> -f payment_provider=mock
  ```

- **Review screenshots.** To capture the opt-in synthetic account and administration screenshots, set `review_screenshots=true`. Campaign composer captures use the separate `campaign_screenshots=true` input. Dispatch using a workflow ref that contains the input you need (for a PR preview, the PR branch), and keep `sha`, `url`, and `ref` bound to the exact PR head and its immutable deployment. Wait for the Vercel-triggered run for that PR SHA to finish first: both runs share a PR-and-SHA concurrency group with cancellation enabled. This runs the full suite, re-posts the `Workspace E2E` and `Workspace E2E allocation` statuses, and uploads screenshots in the dedicated `workspace-account-review-<run>-<attempt>` artifact; the separate general E2E artifact is uploaded on failure. If the screenshot run fails, rerun it and confirm the required status is green before merging.
- **Draft PR Preview evidence.** Set `allow_draft_preview=true` on a manual dispatch for an exact open internal PR head. Use the default-branch workflow if it defines that input, or the reviewed workflow on the exact target branch and SHA. The normal Preview, allocation, migration, and provider checks apply. A run admitted while the PR was draft uses its own concurrency group and publishes no `Workspace E2E` or allocation commit status, even if the PR becomes ready during the run.

- **Unlimited auto-renewal review.** Enable the branch's Unlimited preview and run `payments` in Nexi sandbox mode. On an opted-in draft, the combination of screenshot and Unlimited case opt-ins selects only Unlimited. Use `unlimited_review_locale=en-US` for the paid English journey. It also captures Czech Account controls for the same paid pass using the header language switch and restores English before continuing. Both widths are captured in the same case. The case checks the allocated period before creating a buyer because the paid pass has a manual Renew link only when it ends within the booking horizon. The workflow prefers `PR number % 3 + 1`; the allocator can grant another free shard when the preferred one is busy.

  ```bash
  gh workflow run workspace-e2e.yml --ref "$PR_BRANCH" \
    -f sha="$PR_HEAD_SHA" -f url="$IMMUTABLE_PREVIEW_ORIGIN" -f ref="$PR_BRANCH" \
    -f allow_draft_preview=true -f flows=payments -f payment_provider=nexi \
    -f include_unlimited_pass_auto_renewal=true -f review_screenshots=true \
    -f unlimited_review_locale=en-US
  ```

  After the paid journey's cleanup and shard release, repeat the dispatch with `unlimited_review_locale=cs-CZ` for Czech Workspace checkout and terms. This draft-only run selects only the Unlimited case, holds the period through the normal journal and stops before Pay. The Czech artifact provides no payment acceptance or Nexi screenshots. Keep the original locale of each issued checkout.

  The draft-only `recover_unlimited_run=45856799102` input uses the same allocator and protected checkout environment for a single interrupted synthetic run. It verifies the original GitHub run, the durable buyer and reservation markers, and the exact sandbox payment outcome before invoking the app status route and owned cleanup. The recovery skips fixture admission and the browser suite. Verify all pass-day cancellations, profile expiry, account tombstone, and lease release before dispatching a review.
- If Vercel finishes a preview before an open internal PR exists for its SHA, the `repository_dispatch` E2E run skips with `No eligible open internal PR matches the exact deployment SHA`. Once the PR exists, restart it with the manual dispatch from `main`, using the exact SHA, immutable preview URL, and branch:

  ```bash
  gh workflow run workspace-e2e.yml --ref main -f sha=<head> -f url=<immutable preview URL> -f ref=<branch>
  ```
- **Local run against a preview.** With the same variables in [runner variables](#runner-variables) and the preview's exact `TARGET_SHA`, first run `bun --cwd apps/deskohub-workspace e2e:capacity`. Then run `bun turbo test:e2e --filter=deskohub-workspace` from the repository root. Account and referral fixture creation requires that command's private observation and stops at its 50-minute cutoff, including for direct local calls. See [fixture capacity admission](suite-orchestration.md#dotypos-capacity-and-stale-reservations). The E2E task depends on `i18n:compile` and `@deskohub/igloohome#generate`.
- **Instant navigation only.** `bun run test:instant-navigation` from `apps/deskohub-workspace`. Without `WORKSPACE_E2E_BASE_URL`, the Playwright configs start `turbo dev` and target `http://localhost:3000`, and the administration navigation skips because its seeded administrator needs a preview and its E2E database.
- **Accessibility audit, local.** `test:accessibility` starts `next dev` on port 3110 and reuses whatever already listens there, so check the port is free. A fresh worktree first needs the gitignored generated code: `bun run i18n:compile` and `bun run i18n:compile:administration` in `packages/i18n`, then `bun run temporal-polyfill:build` and `bun run booking-widget:build` in `apps/deskohub-workspace`, and `bun run generate` in `packages/ares`, `dotypos`, `games`, `igloohome` and `nexi` (the PostHog client is committed; its generate rewrites it). Without them every page renders Next's build-error overlay, whose `<html>` has no `lang`, and every case times out in `openSettledPage`. Point `WORKSPACE_TEST_DATABASE_URL`, `DATABASE_URL` and `DATABASE_URL_UNPOOLED` at a disposable `ghcr.io/fboulnois/pg_uuidv7:1.7.0` container (stock Postgres lacks `pg_uuidv7`), run `db:migrate`, then `bun --env-file=.env.local --env-file=.env.development.local run test:accessibility`. The full suite (682 cases, three workers) takes over an hour, and three workers peaked at 17 GB of memory plus 7 GB of swap on the devbox, so run it as a heavy step and narrow it with `--project` and `--grep`. On 2026-11-10 the reservation-form cases (`form` with `#reservation-submit` never found), the four email previews (120-second test timeout) and the cs-CZ and en-US form ARIA snapshots failed locally in every locale, also with one worker on an idle machine.

Bun loads dotenv files before the entry module runs. Email-provider secrets that exist only in Vercel are intentionally unavailable to local E2E.

## Environment contracts

Inspect settings and deployment metadata without printing values.

### Vercel Preview environment (Workspace project)

- Neon integration-managed `DATABASE_URL` and `DATABASE_URL_UNPOOLED`.
- Nexi sandbox `NEXI_API_ORIGIN` and `NEXI_API_KEY`, plus `NEXI_CHECKOUT_CURRENCY_OVERRIDE=EUR` for the current sandbox merchant.
- `WORKSPACE_PAYMENT_PROVIDER` defaults to `nexi`. The app accepts `mock` and `fallback` only on a protected Preview.
- E2E Dotypos URL, credentials, and tenant IDs. The E2E cloud needs at least one active percentage discount group between 0.01% and 90%; the runner picks one deterministically and fails closed when none exists.
- `EMAIL_API_KEY`. Env validation requires it in Preview and production. Recipient routing sends mail for `EMAIL_TEST_DOMAIN` recipients to Console, so E2E sends no real mail; a real person using a preview gets real mail.
- `EMAIL_CAMPAIGN_ADMIN_INBOX` set to an `@deskohub.test` address, so campaign test sends and their confirmation codes stay on Console and in the server logs. `EMAIL_CAMPAIGN_FROM` and `EMAIL_CAMPAIGN_REPLY_TO` are optional in Preview.
- `POSTHOG_FEATURE_FLAG_OVERRIDES={"calendar_sales":true,"customer_discounts":true,"discount_codes":true,"meeting_room_page":true,"office_page":true,"referrals":true,"webmcp_site_tools":true}`. The referral lane needs `referrals:true`, even when the production rollout is off. The site-tools lane (`e2e/instant-navigation/site-tools.pw.ts`) skips its registration cases unless `webmcp_site_tools` is on. The account lane skips the passkey cases unless `login_passkeys` is on, and the sign-in code case unless `login_email_code` is on; turn them on for a PR with a branch-scoped override. A branch-scoped override replaces the whole map, so include every flag. Set it before the preview is built; Vercel accepts a branch scope only after the branch is pushed.
- The saved-card case derives its expectation from the generated flag snapshot. Mirror any branch-specific `saved_payment_methods` override in `savedPaymentMethodsOverrides` in `e2e/config.ts` under the PR number. Enabled previews must complete Nexi enrollment, payment and removal. Disabled previews must hide card management.
- `GOOGLE_CALENDAR_SALES_ID` for the dedicated E2E sales calendar (see [fixtures](fixtures.md#calendar-sale-event)).
- `VERCEL_AUTOMATION_BYPASS_SECRET` for Deployment Protection.

Never put production Nexi, Dotypos, or database credentials in Preview. Never add callback-origin or BotID test overrides.

### GitHub `workspace-checkout-e2e` environment

| Name | Kind | Purpose |
| --- | --- | --- |
| `WORKSPACE_E2E_POSTHOG_PROJECT_TOKEN`, `WORKSPACE_E2E_POSTHOG_HOST` | Variables | Public ingest token and host for E2E traces. Management and trace-read keys stay secrets elsewhere. |
| `WORKSPACE_E2E_VERCEL_TOKEN` | Secret | Opaque token for the request-log history route; never enters Vercel or app config. |
| `WORKSPACE_E2E_VERCEL_PROJECT` | Variable | Project for log retrieval. |
| `WORKSPACE_E2E_COORDINATOR_DATABASE_URL` | Secret | Allocator role; used only by the trusted allocation action. |
| `WORKSPACE_E2E_PROVIDER_PERMIT_DATABASE_URL` | Secret | Connect-only role for the replay permit. |
| `WORKSPACE_E2E_BETTER_AUTH_SECRETS` | Secret | Copy of the shared Preview `BETTER_AUTH_SECRETS` for ordinary and nightly runs. Checkout, referral, and administrator tests use it for [seeded sessions](referral-lane.md#seeded-sessions). |
| `WORKSPACE_BACKEND_PREVIEW_BETTER_AUTH_SECRETS` | Secret | Dedicated signer for the approved backend pilot. Use the same versioned value in the exact pilot branch's Vercel Preview `BETTER_AUTH_SECRETS` and the pilot's GCP signing secret. The workflow validates it before acquiring the preview lease and passes it to the runner as `WORKSPACE_E2E_BETTER_AUTH_SECRETS`. |
| `WORKSPACE_E2E_AUTOMATION_SCHEDULER_ORIGIN` | URL | Tagged nightly scheduler Cloud Run URL from the deployment readback. |
| `WORKSPACE_E2E_AUTOMATION_INVOKER` | Service account | Sandbox scheduler identity. Run `gcloud` with credentials allowed to mint ID tokens for this account. |
| `WORKSPACE_E2E_DOTYPOS_*` | Secrets | E2E Dotypos cloud; mapped to `DOTYPOS_*` per step. |
| `VERCEL_AUTOMATION_BYPASS_SECRET`, `NEON_API_KEY`, `TURBO_TOKEN` | Secrets | Protection bypass, branch lookup, remote cache. |

The optional backend preview pilot uses `workspace-backend-preview-e2e` for protected `main`. Its reviewed jobs verify the exact Vercel deployment and recheck the tested backend generation. They use the preview deployment metadata token and protection bypass. The candidate test job retains its existing preview fixtures. `Workspace backend preview proof` publishes pilot coverage only after GitHub concludes the exact `Workspace E2E` attempt successfully and confirms the same live generation. PR flow changes require a fresh pilot run.

### Runner variables

`e2e/e2e-env.ts` selects, validates, and decodes these once and passes typed config to telemetry, Layers, and child processes. The `test:e2e` entry in the root `turbo.json` lists them in `passThroughEnv`.

- `WORKSPACE_E2E_BASE_URL`: the one target origin. The runner validates it as an immutable HTTPS Vercel deployment and uses it for browser cases, availability, readiness, webhook replays, and checkout status.
- `WORKSPACE_E2E_PAYMENT_PROVIDER`: the expected preview mode, `nexi` by default. A manual run can choose `nexi`, `mock`, or `fallback` to override the repository Actions variable of the same name. Checkout and administrator navigation setup verify the value returned by the protected `GET /api/preview-payments/nexi` before seeding data. A mismatch requires a preview built with the matching application setting or a run whose expected value matches that preview.
- `DATABASE_URL` (pooled), `WORKSPACE_E2E_DATABASE_URL_UNPOOLED`, `WORKSPACE_E2E_DATABASE_ALLOWLIST` (direct): must identify the database behind that same preview.
- `NEXI_API_ORIGIN`: the sandbox origin, supplied explicitly.
- `WORKSPACE_E2E_ALLOCATION_SHARD`, `WORKSPACE_E2E_PROVIDER_PERMIT_REQUIRED`, `WORKSPACE_E2E_PROVIDER_PERMIT_DATABASE_URL`: see [suite orchestration](suite-orchestration.md).
- `WORKSPACE_E2E_EXECUTION_CONTEXT`: `manual` or `ci`. Locally it defaults to `manual`; the workflow sets `manual` for `workflow_dispatch` and `ci` for the repository dispatch. A rerun keeps its trigger's value.
- `WORKSPACE_E2E_FLOWS`: optional `all`, `none`, or comma-separated flow IDs from `e2e/flows.ts`. Defaults to `all` when unset. Manual `workflow_dispatch` also accepts a `flows` input.
- `WORKSPACE_E2E_NIGHTLY_CASES=true`: also run the nightly cases (see [nightly run](#nightly-run)). The workflow sets it only for a validated nightly target dispatched with `include_nightly_cases`.
- `WORKSPACE_E2E_REVIEW_SCREENSHOTS=true`: opt-in general account PR review screenshots, including the administration Overview and customer calendar captures (see [browser driving](browser-driving.md#review-screenshots)). A manual workflow dispatch sets it only when `review_screenshots=true`; PR preview events leave it unset.
- `WORKSPACE_E2E_UNLIMITED_REVIEW_LOCALE`: the locale for the opted-in Unlimited checkout review. The manual workflow supplies it only with both `review_screenshots` and `include_unlimited_pass_auto_renewal` enabled. The input accepts `en-US` and `cs-CZ` and defaults to `en-US`. Checkout execution requires `en-US` until the Czech Nexi sandbox controls are verified.
- `WORKSPACE_E2E_CAMPAIGN_REVIEW_SCREENSHOTS=true`: opt-in campaign-composer screenshots only. A manual workflow dispatch enables this with `campaign_screenshots=true`; it does not enable general account captures.

## Preview database

The Neon/Vercel integration owns the preview branch `preview/<internal-head-ref>`, including its creation and deletion. After `test-e2e` takes the preview lease and before it installs the candidate's dependencies, the workflow resolves the database.

1. Finds exactly one non-primary branch with that name using pinned `neonctl@2.30.1`, installed once.
2. Gets its direct and pooled connection strings and masks each at once.
3. Migrates with the direct URL (`bun run db:migrate`) before stale cleanup, capacity validation, and browser setup.

For the approved backend pilot, `resolve-backend-preview` waits for the exact backend revision before E2E takes the lease. Under the lease, `test-e2e` verifies the approved Neon branch and the same generation before migration. See the [backend preview pilot](../../deskohub-workspace-operations/references/backend-preview-pilot.md).

Runtime traffic uses the pooled URL; migrations, assertions, and the allowlist use the direct URL. The workflow fails closed when the branch is missing, ambiguous, primary, or mismatched. It never falls back to production or shared development. Don't create, expire, or delete integration-owned branches from the repository.

The preview is Ready before CI migrates it. Keep the Workspace build database-independent, and make schema changes compatible with that order. Don't add migrations to the Vercel build.

Production-derived preview branches may hold only the inherited Better Auth login email, pending-verification email, short-lived rate-limit IP keys, passkey rows (including customer-written labels), customer AI-agent OAuth consent, client, and token rows (including hashed tokens and the encrypted refresh replay copy), administrator role grants, and the administrator login-email snapshots in administrator provenance records. Everything else, including every fixture and all Dotypos profile and reservation data, is synthetic. Don't add a branch scrubber or an alternate parent branch.

Put database integration assertions inside the normal E2E runner and use its scoped `E2EDatabase` service. Don't add a dedicated script, Turbo task, file-naming convention, environment switch, or per-case database allowlist for them. Repository-level proofs that need no deployed app, such as invoice issuance, numbering, and immutability, belong in the owning repository's colocated `*.postgres.test.ts` instead: they need an exclusive database, and the shared preview branch can give them one only by serializing them after every paid case. E2E code may reuse application repositories only through their injectable service contracts; importing a contract must not initialize the app database pool, load the app keyring, or validate unrelated app variables.

## Protection and callbacks

- Browser navigation sets the bypass cookie. Readiness checks and direct webhook replays send `x-vercel-protection-bypass`. Workspace appends the bypass query parameter to preview Nexi result and notification URLs.
- Prime the bypass cookie with a stable public asset the app ships, and require success. A missing asset returns 404 even with a valid bypass.
- Playwright code primes it only through `primePreviewAccess` or `enablePreviewAccess` in `e2e/preview-access.ts`, or through `session.primePreviewAccess` on an `E2EBrowserSession`, which uses the same exchange once per origin. They send the secret only to an immutable Workspace deployment origin, exchange it for Vercel's `_vercel_jwt` cookie with a Node `fetch` outside Playwright, and add that cookie to the context. Never pass the secret to `context.request`, `extraHTTPHeaders`, or any other Playwright API: Playwright error messages echo request headers, and traces record them in the `.trace` and `.network` files. A raw trace still holds the cookie and the preview origin, so it never leaves the runner: see the Playwright trace rule below.
- Non-production callback origins come from `VERCEL_URL`; production uses `VERCEL_PROJECT_PRODUCTION_URL`.
- Preview visitor GET and HEAD navigation redirects to the immutable callback origin before sign-in and reservation preparation, so host-only session and checkout cookies live on the host Nexi returns to. The immutable-host suite doesn't cover this; when you change the boundary, check direct alias page loads and client navigation by hand.
- BotID runs only in Vercel production. Read the `deskohub-workspace-botid` skill before changing that boundary.
- Replay targets `/api/preview-payments/nexi` or `/api/preview-payments/mock-payment` according to the provider persisted for the attempt. The handler reads authoritative payment state from that provider.

## CI workflow rules

- The repository-dispatch workflow definition comes from the default branch even when the job checks out the PR SHA. Don't make exact-SHA validation depend on a workflow-level value changed in the same PR; keep expectations in the checked-out runner or in an already-compatible dispatch contract.
- When you add a runner-owned workflow variable, add it to `passThroughEnv` for `test:e2e` in the root `turbo.json` and test the workflow-to-task boundary. Turborepo's strict env mode drops it silently otherwise.
- The Bun package cache uses an exact `bun.lock` key with no restore keys. The `fill-bun-package-cache` job checks out the exact SHA, looks the key up, and on a miss copies `bun.lock`, tracked `package.json` files, and tracked `*.patch` files into `$RUNNER_TEMP`, runs `bun install --frozen-lockfile --ignore-scripts` there, and saves the entry. It runs no exact-SHA code, `bunfig.toml`, `.npmrc`, or lifecycle script; keep it that way, and extend `scripts/workspace-e2e-bun-cache-fill.test.ts` when you change the fill. `test-e2e` needs that job and only restores the entry. Never call `oven-sh/setup-bun` directly in this workflow: its post-job save would put a binary that exact-SHA code could replace into the default-branch scope every workflow restores from.
- `test-e2e` sets up Bun with `.github/actions/setup-bun`, checked out from `github.workflow_sha` with the allocation action, before any exact-SHA code runs. The action only restores the Bun release archive (keyed by Bun version, OS and architecture). On a miss it downloads the archive with `curl --retry-all-errors` and doubling waits. On a hit or a miss it installs the archive only if it matches the pinned `bun-sha256`, the `bun-linux-x64.zip` line of the release's `SHASUMS256.txt`. `setup-bun` with `no-cache` then reuses that binary. `.github/workflows/bun-release-cache.yml` saves the entry on `main` from main's code and restores it twice a week so it isn't evicted; a saved entry can't be overwritten. The restore extracts the whole entry before the digest check, so the entry's trust rests on that writer: never add a save of a `bun-release-*` key anywhere else. When you bump Bun, change the version and digest in both workflows; `scripts/workspace-e2e-workflow.test.ts` checks they match, and `scripts/setup-bun-action.test.ts` runs the download and install against a fake release host.
- The workflow sets `cache-mode: read`, so every job's token can restore but not save; only `fill-bun-package-cache` overrides it with `write`. Dispatch triggers otherwise default to `write` in the default-branch scope every workflow restores from, and exact-SHA code in `test-e2e` could tamper with a later action or read its token. Explicit saves in `test-e2e` would be refused, so never add one, and never use `actions/cache` there (its post-job save runs after everything). `scripts/workspace-e2e-workflow.test.ts` checks each job's effective mode and that the fill job holds the only save. Give a new cache a restore-only step in `test-e2e` and a writer that runs no exact-SHA code, like the fill job or the main-only writer below.
- The WebKit browser comes from `.github/actions/restore-playwright-webkit`, checked out from `github.workflow_sha` and run before `Install repository dependencies`. It reads the exact `@playwright/test` pin from `apps/deskohub-workspace/package.json` as data (a range fails the step) and restores `~/.cache/ms-playwright` under `workspace-e2e-playwright-webkit-<os>-<arch>-<ImageOS>-<version>`, with no restore keys. On a miss, `Install Workspace Playwright WebKit` downloads the browser as it always did. `.github/workflows/playwright-webkit-cache.yml` saves the entry on `main` from main's pin, when that pin, the action or the workflow changes, and restores it twice a week so it isn't evicted. Never add a save of a `workspace-e2e-playwright-webkit-*` key anywhere else (the new prefix only keeps old entries, which E2E runs saved after exact-SHA code, from being restored), keep the writer on E2E's runner (the key holds its image), and keep the pin exact; `scripts/restore-playwright-webkit-action.test.ts` checks the pin matches the installed version.
- The Playwright reporter writes each job's whole summary in the Playwright step. Don't assemble Markdown across steps; each step has its own `GITHUB_STEP_SUMMARY` file.
- Failure artifacts (`e2e-artifacts/**`) are kept for seven days. The repository is public, so they hold nothing a sanitized HAR wouldn't.
- Playwright traces are off except in the `webkit` project, which keeps one per failed test (`retain-on-failure`). The first reporter in `workspaceE2EPlaywrightReporter`, `e2e/playwright-trace-reporter.ts`, replaces each `trace.zip` with `sanitized-trace.zip` as the test ends (`e2e/playwright-trace-sanitizer.ts`, with the HAR rules from `e2e/artifact-sanitization.ts`). It fails closed: a trace it can't sanitize, or one that still holds a registered secret or the preview host, is deleted and the run output says so. The upload step excludes `trace*.zip` and Playwright's `.playwright-artifacts-*` working folders (a `maxFailures` stop can leave raw trace files there; hidden paths are also skipped by default), so nothing raw leaves the runner. At the end of the run it also deletes any `trace*.zip` no test reported. Screenshot pixels can't be redacted, so trace only pages that render no secret, the rule the failure screenshots already follow. The reporter runs in the runner process and knows only the bypass secret and the credentials the trace recorded, not secrets a worker registered. Before turning on a trace for another project, give the reporter that project's secrets, and keep new trace fields covered in `playwright-trace-sanitizer.test.ts` and `playwright-trace-sanitizer.browser-acceptance.test.ts`.

## Verify a change

Run from the repository root:

```bash
bun turbo i18n:compile --filter=deskohub-workspace
bun turbo test --filter=deskohub-workspace
bun turbo typecheck --filter=deskohub-workspace
bun turbo lint --filter=deskohub-workspace
git diff --check
```

`bun turbo test` generates the API clients and Paraglide output first. After that, run single files from `apps/deskohub-workspace` with `bun run test <path>`, which supplies the preload and `--parallel=1`.

For a deployed run, record only non-secret evidence:

1. The tested SHA equals the deployment SHA, and the target is the immutable deployment URL.
2. No deployment, alias, or domain change happened inside E2E.
3. The migrated Neon branch backs that preview and is neither production nor shared development.
4. Navigation passed Deployment Protection, the reported provider matched the run's selection before fixture seeding, and the hosted return and webhook replay reached that preview.
5. A deliberate case failure stops new admissions while running tests close their own browser contexts and clean up exactly.
