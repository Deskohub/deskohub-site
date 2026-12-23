---
name: verify-production-deploy-rollback
description: Workspace production deploy, Cloud Run staging and cutover, Vercel promotion, Neon migration ordering, dual rollback, recovery-needed, release locked, in-doubt writer lock, ReleaseWriterBusy, unlock, unverified release, release confirm, ReleaseApplyPending, TLA+, TLC, statechart.
---

# Verify Workspace production deployment and rollback

From the repository root, run:

```sh
packages/workspace-infrastructure/formal/production-deploy-rollback/verify.sh
```

Install the repository dependencies first. The runner checks the actual workflow contract with Bun, then runs the bounded TLA+ model and deliberate fault variants with TLC on Java. It downloads a pinned, checksum-verified TLC jar when `TLA2TOOLS` is unset. Use /statechart to interpret the shortest counterexamples and regenerate the Mermaid chart from the tracked model, config, and view. Keep the chart and checker output in a scratch directory.

## Coverage

Code sync commit `46753dd224a1f5f6cd379fc979b16de27cf877ab`.

- `.github/workflows/deploy-workspace-production.yml` jobs `vercel-baseline`, `gcp-baseline`, `vercel-build`, `gcp-stage`, `migrate-and-verify`, and `cutover`. They bind verification, mutation and recovery to the same run and keep the two rollback steps in the cutover job.
- `apps/deskohub-workspace/scripts/production-build.ts` function `buildStagedProductionDeployment` creates an unpromoted deployment.
- `apps/deskohub-workspace/scripts/production-release.ts` functions `emitRollbackTarget`, `verifyCutoverInputs`, `promoteStagedDeployment`, `assertAuthSessionReady`, `assertEmailPreferencesRpcReady`, `verifyCanonicalAliasServes`, and `assertCanonicalLandingReady` implement the Vercel verification and recovery boundaries.
- `apps/deskohub-workspace/scripts/production-release-workflow.test.ts` checks the real job dependencies, step order, rollback guards, recovery targets and timeout budget.
- `packages/workspace-infrastructure/src/release/release-command.ts` commands `baseline`, `foundation`, `stage`, `verify-cutover-evidence`, `promote`, `confirm`, and `restore` connect the workflow to the release record and Cloud Run.
- `packages/workspace-infrastructure/src/release/release-delivery.ts` functions `releaseBaseline`, `applyReleaseFoundation`, `stageRelease`, `promoteRelease`, `confirmRelease`, and `restoreCoordinatedRelease` check baseline and candidate readback and fence traffic changes. `release-reconciler.ts` functions `stage`, `promote`, `restore`, `settleApply`, and `confirmPromotion` govern those record transitions. A promotion that serves stays pending, marked `unverifiedSince`, until `confirm` records that its checks passed. So the record's `active` is always the last good release, and every release refuses to start over an unverified one.
- `packages/workspace-infrastructure/src/release/alchemy-service-apply.ts` function `alchemyStackCommand` limits resource selection. `packages/workspace-infrastructure/src/workspace-stack.ts` function `declareRecordedWorkspaceServices` enforces the generation fence and declares absence for first-release rollback. `release-writer.ts` functions `withReleaseWriter` and `applyAsWriter` plan each deploy as a run of its own, keep an unresolved deploy locked, and let only the restore of the same cutover take over an in-doubt lock. `release-reconciler.ts` function `withdraw` takes back a promotion whose deploy never started. A restore of a good release is never taken back, because the release it undoes still serves. `interrupted-release.test.ts` interrupts a real process the way GitHub does.
- `packages/workspace-infrastructure/src/workspace-stack.ts` function `declareWorkspaceFoundation` declares the Cloud Scheduler jobs, which `packages/workspace-infrastructure/scripts/production-stack-config.ts` enables in production. The `gcp-stage` job applies the foundation before migration. The jobs call the scheduler worker's service URL, so they reach whichever revision serves.
- `packages/workspace-infrastructure/formal/production-deploy-rollback/ProductionDeployRollback.tla` models the production pipeline. Both providers begin on their recorded baseline. Cloud Run has disabled, existing, and first-deploy modes. A first backend is absent until its promotion after migration.

## Rules and counterexamples

| Rule | Promise | Deliberate fault |
| --- | --- | --- |
| `NoPreMigrationLiveTraffic` | Successful production migration precedes any candidate traffic. | Phase 1 sends Cloud Run traffic to the candidate before migration. |
| `NoSilentBrokenOrSplitTerminalState` | A release ends with both candidates verified, the attempted sides restored, or an explicit recovery-needed result. | Canonical smoke fails after both promotions. Recovery restores Vercel, drops Cloud Run from recovery, and declares a restored release with Cloud Run still serving the candidate. |
| `NoPromotedUntestedRelease` | Vercel receives traffic only after staged verification and, when enabled, healthy Cloud Run. Success requires canonical smoke. | Promotion completes and the workflow reports success without canonical smoke. |
| `RollbackTargetsRecordedBaseline` | Recovery targets the release captured before staging for each provider, including an absent first backend. | An ambiguous Vercel promote enters recovery, which selects an unrelated revision. |
| `LockedExactlyWhileInDoubt` | Releases are locked exactly while a deploy's outcome is unproven, or while a rollback could not record the release it must undo. A step that changed nothing never blocks the next release. | A promotion that failed while planning keeps the lock. Separately, a rollback that took over an in-doubt lock and then failed while planning frees it. |
| `OnlyCheckedReleaseIsGood` | The record names a release as good only once its checks have passed. | The promotion itself makes the release good. Separately, it is confirmed before the canonical checks. |
| `NextReleaseStartsFromTruth` | When the lock is free and nothing is pending, the record names the release Cloud Run serves. | A deploy that changed some services is recorded as never started. |
| `FailedReleaseNeverBecomesBaseline` | After a cutover that did not finish, a lost runner included, the next release starts only when Cloud Run serves the baseline and the record names it. The exception is a release whose confirmation landed just before the workflow was lost or its rollback failed to reach the record: it passed every check. | The runner is lost after a promotion that made its release good at once. Separately, a check result is recorded, the workflow still rolls back, and that rollback takes its traffic change back or frees the lock without recording one. |
| `RollbackRefusedOnlyWhileHeld` | The automatic rollback runs unless the failed promotion's run may still be alive, and then it changes nothing. | The rollback refuses an in-doubt lock. Separately, it takes over a held one. |
| `CHECK_DEADLOCK` | Every in-flight state can progress or recover. Completed states have the explicit `Done` action. | Removing `Done` leaves a completed recovery with no transition. |

## Assumptions and recovery limits

The model covers one serialized workflow invocation with one release candidate and one rollback target per provider. A failure, step timeout, or ordinary cancellation may occur before or after a provider accepts promotion. Each attempted side can fail recovery independently. A failed Cloud Run promotion or restore ends in planning, in a deploy whose run recorded its end, in a deploy whose run was killed, or in a readback that never settles. The chart folds substeps within a phase and individual rollback attempts into the recovery node. Database migrations are forward-only and must preserve compatibility with the serving baselines. The foundation, including Cloud Scheduler jobs, is forward-only too, and recovery does not restore it. The runner can be lost in every phase, and a rollback can fail before it takes the lock. The Cloud Run record says nothing about Vercel. If a confirmation lands, the workflow still rolls back, and only the Vercel side of that rollback succeeds, the record names a good release that Vercel no longer matches. With `WORKSPACE_GCP_PRODUCTION_BACKEND_DEPLOY` off there is no release record, so nothing marks an unverified Vercel deployment. Provider internals, delayed external writes beyond the verification window, and concurrent manual mutation are outside the model.

Cloud Run recovery also assumes the recorded baseline image still exists in Artifact Registry. Cleanup (`artifactRepositoryProps`) deletes images older than 14 days outside the 10 newest, but keeps every image tagged `pinned-<digest hex>`. Under the writer lock, `pinReleaseImages` in `release-image-pins.ts` pins the pending target, active, and previous images before each apply, and `unpinStaleReleaseImages` removes the pins of images the record no longer names after a settle, the foundation, a stack deploy, or a restore to absence. A missing target fails before the traffic change is recorded. An active or previous image pruned before its pin existed only logs a warning, and restoring that release then ends recovery-needed. A registry API that cannot answer fails other operations before their apply, but `restore` and `recover` log it and continue. Releases in their compatible window aren't pinned.

For out-of-band recovery, use the staged and baseline identity artifacts from the same run attempt. In the protected production context, run `bun scripts/production-release.ts rollback --url <baseline-url> --id <baseline-id>` from `apps/deskohub-workspace` to restore and verify Vercel. From `packages/workspace-infrastructure`, run `bun run release restore --baseline workspace-gcp-baseline.json --staged workspace-gcp-staged.json` with the production stack configuration and authentication. This checks the recorded API revision and worker digests or verifies that the services are absent for a first deployment. The command refuses once an earlier restore has recorded its traffic change. Then finish that one with `bun run release recover`. It also refuses, without moving traffic, when Cloud Run no longer has the baseline's revision.

Restoring either provider doesn't restore the foundation: Cloud Scheduler jobs the release applied keep running. A Vercel baseline whose `vercel.json` still declares `crons` therefore fires the same routes as Cloud Scheduler. After rolling Vercel back to such a baseline, pause the Workspace Scheduler jobs (`gcloud scheduler jobs pause`) in the production project, or re-apply the foundation with `schedulesEnabled: false`, until a release without Vercel crons serves again.

Keep the incident marked recovery-needed until both providers verify their baselines. Rerun all jobs to restart a workflow attempt because its identity artifacts are attempt-specific.

## Which failures lock releases

| What failed | Lock | What happens next |
| --- | --- | --- |
| Planning a foundation, stage or promotion | Free | Nothing was deployed. Fix the cause in the log and release again. After a failed promotion, the workflow's rollback only proves that the baseline still serves. |
| Planning a rollback, after its retries | Free, but the restore stays pending | The failed release may still serve, so the next release refuses. Fix the cause in the log and run `bun run release recover`. |
| A rollback that failed before it took the lock, such as an unreadable release record or Cloud Run service | Free, but the release stays unverified | The failed release still serves, so the next release refuses. Run the same `restore` command again. |
| A rollback that took the lock but could not record its restore, or failed while planning the removal of a first release | Free, but the release stays unverified | The same. If the baseline's image or revision is gone, follow "The last good release cannot serve". |
| The same, after the workflow had already recorded that the checks passed | In doubt | The record names the release as active, but the workflow gave it up. Unlock, then run the same `restore` command again. Release first only if the baseline can no longer serve. |
| Nothing failed, but the run ended before it recorded that the checks passed, such as a runner lost during them | Free, but the release stays unverified | The next release refuses. Follow "A release that stays unverified". |
| A promotion's deploy, or a cancelled or timed out promotion | In doubt | The workflow's rollback takes the lock over, waits for running rollouts to end, restores the baseline and frees the lock. |
| A foundation or stage deploy | In doubt | Releases stay locked. Live traffic didn't move. |
| The rollback itself, after its takeover | In doubt | Releases stay locked and the run reports `recovery-needed`. |
| A run killed before it could record its end, such as a lost runner | Held | Releases stay locked, and the rollback refuses. Nothing proves that the run has stopped. |

Planning runs `alchemy plan`. It changes no resource the stack declares, but it is not free of writes: it takes and drops Alchemy's state lease, and it corrects the state bucket's own access settings if they drifted.

Never treat a failure as safe to retry unless its error says that no resource changed. An in-doubt lock proves that its own run has ended, not that every request it sent has landed.

## A release that stays locked

Run these from `packages/workspace-infrastructure` in the protected production context, with the production stack configuration and authentication.

1. Run `bun run release status`. Note the lock's `holder`, `operation` and `acquiredAt`, and the record's `pendingApply` and `active`.
2. Find the workflow run that started the operation at that time. Confirm that it has ended.
3. Confirm in Cloud Run that no operation is still running on the Workspace services. A write that run sent can still land after the unlock.
4. Run `bun run release unlock --holder <holder>`. It refuses while a service is rolling out.
5. If the run was killed, wait until at least 60 seconds after it ended. Its Alchemy state lease lasts that long, and every plan fails until it expires.
6. Settle what the run left:
   - `pendingApply` is null and `active` is a release whose cutover did not finish successfully: restore with that run attempt's artifacts, as described under out-of-band recovery. Don't release first, because the next release would take the failed one as its rollback target. Release first only if the restore cannot work because the baseline's image or revision is gone.
   - A pending `promote` with `unverifiedSince`: follow "A release that stays unverified".
   - `pendingApply` is null and `active` is the last good release: fix the cause and release again.
   - Any other pending `promote`: restore with that run attempt's artifacts, as described under out-of-band recovery.
   - A pending `restore`: compare its target release ID, revision and image digest with the saved baseline. If they match, run `bun run release recover`. If they don't, reconcile first.
7. Run `bun run release status` again. Confirm that `writer` and `pendingApply` are null and that `active` is the expected release.

## A release that stays unverified

`status` shows a pending `promote` with `unverifiedSince`. The release serves, `active` is still the last good release, and every new release refuses in `gcp-baseline`, before anything is built or migrated. Choose one way out:

- Go back: restore both providers with that run attempt's artifacts, as described under out-of-band recovery. This is the safe choice whenever a check failed or you can't tell.
- Keep it, only if Vercel serves the staged deployment of the same run attempt. From `apps/deskohub-workspace`, run `bun scripts/production-release.ts verify-canonical`. Then repeat the Cloud Run health checks of the `cutover` job against the API and webhooks origins. If all pass, run `bun run release confirm --release-id <id>` from `packages/workspace-infrastructure`. It proves only that Cloud Run still serves the release. You vouch for the rest.

A pending `promote` without `unverifiedSince` never got that far, or older release code rewrote the record. Restore it, or run `bun run release recover` and then choose as above. Don't run `recover` from a checkout older than the `confirm` command: it makes the release good without its checks.

### The last good release cannot serve

A restore fails with `ReleaseRevisionGone` or `ReleaseImageMissing`, or it stays pending and `recover` keeps failing.

1. Run `bun run release status`. If another good release is listed under `previous` or `compatible`, run `bun run release restore --release-id <id> --expected-generation <generation>`, and return Vercel to the deployment that belongs to it.
2. Otherwise return to the unverified release. If the restore is pending, its ID is in `pendingApply.undoes`: run `bun run release restore` with that ID. It comes back unverified.
3. Check it by hand as above and confirm it. If it fails its checks too, no good version is left. Confirming it anyway is the only way to let a fix ship, and a failed fix then returns to it. Decide that with the owner, and never as a shortcut.

## Scratch check

Temporarily deleting the real `Verify canonical Vercel smoke` step from the cutover job made the workflow contract test fail in the verification runner, the code counterpart of the `skipSmoke` fault. Restoring the step returns both the workflow check and TLC to green.

## Keeping the model synchronized

When a covered file changes, read the shortest trace with /statechart and replay its actions against the workflow contract or release command tests. If the real pipeline permits the trace, fix the code and add or extend a test that would catch it. If the abstraction admits a transition the source rules out, fix the abstraction and preserve the invariant. For an intended pipeline change, update the model, tests, and coverage record together. Run the clean model and deliberate faults before advancing the sync commit. Use /maintain-formal-verification-skill when aligning the model after code changes.
