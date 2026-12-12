---
name: verify-production-deploy-rollback
description: Workspace production deploy, Cloud Run staging and cutover, Vercel promotion, Neon migration ordering, dual rollback, recovery-needed, TLA+, TLC, statechart.
---

# Verify Workspace production deployment and rollback

From the repository root, run:

```sh
packages/workspace-infrastructure/formal/production-deploy-rollback/verify.sh
```

Install the repository dependencies first. The runner checks the actual workflow contract with Bun, then runs the bounded TLA+ model and deliberate fault variants with TLC on Java. It downloads a pinned, checksum-verified TLC jar when `TLA2TOOLS` is unset. Use /statechart to interpret the shortest counterexamples and regenerate the Mermaid chart from the tracked model, config, and view. Keep the chart and checker output in a scratch directory.

## Coverage

Code sync commit `b59e05d97d479313d28aba7d9c4e9061ab567f20`.

- `.github/workflows/deploy-workspace-production.yml` jobs `vercel-baseline`, `gcp-baseline`, `vercel-build`, `gcp-stage`, `migrate-and-verify`, and `cutover`. They bind verification, mutation and recovery to the same run and keep the two rollback steps in the cutover job.
- `apps/deskohub-workspace/scripts/production-build.ts` function `buildStagedProductionDeployment` creates an unpromoted deployment.
- `apps/deskohub-workspace/scripts/production-release.ts` functions `emitRollbackTarget`, `verifyCutoverInputs`, `promoteStagedDeployment`, `assertAuthSessionReady`, `assertEmailPreferencesRpcReady`, `verifyCanonicalAliasServes`, and `assertCanonicalLandingReady` implement the Vercel verification and recovery boundaries.
- `apps/deskohub-workspace/scripts/production-release-workflow.test.ts` checks the real job dependencies, step order, rollback guards, recovery targets and timeout budget.
- `packages/workspace-infrastructure/src/release/release-command.ts` commands `baseline`, `foundation`, `stage`, `verify-cutover-evidence`, `promote`, and `restore` connect the workflow to the release record and Cloud Run.
- `packages/workspace-infrastructure/src/release/release-delivery.ts` functions `releaseBaseline`, `applyReleaseFoundation`, `stageRelease`, `promoteRelease`, and `restoreCoordinatedRelease` check baseline and candidate readback and fence traffic changes. `release-reconciler.ts` functions `stage`, `promote`, `restore`, and `settleApply` govern those record transitions.
- `packages/workspace-infrastructure/src/release/alchemy-service-apply.ts` function `alchemyStackCommand` limits resource selection. `packages/workspace-infrastructure/src/workspace-stack.ts` function `declareRecordedWorkspaceServices` enforces the generation fence and declares absence for first-release rollback. `release-writer.ts` functions `withReleaseWriter` and `applyAsWriter` keep an unresolved apply locked.
- `packages/workspace-infrastructure/src/workspace-stack.ts` function `declareWorkspaceFoundation` declares the Cloud Scheduler jobs, which `packages/workspace-infrastructure/scripts/production-stack-config.ts` enables in production. The `gcp-stage` job applies the foundation before migration. The jobs call the scheduler worker's service URL, so they reach whichever revision serves.
- `packages/workspace-infrastructure/formal/production-deploy-rollback/ProductionDeployRollback.tla` models the production pipeline. Both providers begin on their recorded baseline. Cloud Run has disabled, existing, and first-deploy modes. A first backend is absent until its promotion after migration.

## Rules and counterexamples

| Rule | Promise | Deliberate fault |
| --- | --- | --- |
| `NoPreMigrationLiveTraffic` | Successful production migration precedes any candidate traffic. | Phase 1 sends Cloud Run traffic to the candidate before migration. |
| `NoSilentBrokenOrSplitTerminalState` | A release ends with both candidates verified, the attempted sides restored, or an explicit recovery-needed result. | Canonical smoke fails after both promotions. Recovery restores Vercel, drops Cloud Run from recovery, and declares a restored release with Cloud Run still serving the candidate. |
| `NoPromotedUntestedRelease` | Vercel receives traffic only after staged verification and, when enabled, healthy Cloud Run. Success requires canonical smoke. | Promotion completes and the workflow reports success without canonical smoke. |
| `RollbackTargetsRecordedBaseline` | Recovery targets the release captured before staging for each provider, including an absent first backend. | An ambiguous Vercel promote enters recovery, which selects an unrelated revision. |
| `CHECK_DEADLOCK` | Every in-flight state can progress or recover. Completed states have the explicit `Done` action. | Removing `Done` leaves a completed recovery with no transition. |

## Assumptions and recovery limits

The model covers one serialized workflow invocation with one release candidate and one rollback target per provider. A failure, step timeout, or ordinary cancellation may occur before or after a provider accepts promotion. Each attempted side can fail recovery independently. The chart folds substeps within a phase and individual rollback attempts into the recovery node. Database migrations are forward-only and must preserve compatibility with the serving baselines. The foundation, including Cloud Scheduler jobs, is forward-only too, and recovery does not restore it. Provider internals, delayed external writes beyond the verification window, concurrent manual mutation, forced cancellation, runner loss, and hard job termination are outside the model.

Cloud Run recovery also assumes the recorded baseline image still exists in Artifact Registry. Cleanup (`artifactRepositoryProps`) deletes images older than 14 days outside the 10 newest, but keeps every image tagged `pinned-<digest hex>`. Under the writer lock, `pinReleaseImages` in `release-image-pins.ts` pins the pending target, active, and previous images before each apply, and `unpinStaleReleaseImages` removes the pins of images the record no longer names after a settle, the foundation, a stack deploy, or a restore to absence. A missing target fails before the traffic change is recorded. An active or previous image pruned before its pin existed only logs a warning, and restoring that release then ends recovery-needed. A registry API that cannot answer fails other operations before their apply, but `restore` and `recover` log it and continue. Releases in their compatible window aren't pinned.

For out-of-band recovery, use the staged and baseline identity artifacts from the same run attempt. In the protected production context, run `bun scripts/production-release.ts rollback --url <baseline-url> --id <baseline-id>` from `apps/deskohub-workspace` to restore and verify Vercel. From `packages/workspace-infrastructure`, run `bun run release restore --baseline workspace-gcp-baseline.json --staged workspace-gcp-staged.json` with the production stack configuration and authentication. This checks the recorded API revision and worker digests or verifies that the services are absent for a first deployment.

Restoring either provider doesn't restore the foundation: Cloud Scheduler jobs the release applied keep running. A Vercel baseline whose `vercel.json` still declares `crons` therefore fires the same routes as Cloud Scheduler. After rolling Vercel back to such a baseline, pause the Workspace Scheduler jobs (`gcloud scheduler jobs pause`) in the production project, or re-apply the foundation with `schedulesEnabled: false`, until a release without Vercel crons serves again.

An in-doubt writer lock means an outstanding provider write might still land. Inspect `bun run release status` and reconcile the provider operation before following the break-glass instructions in `bun run release unlock --help`. Keep the incident marked recovery-needed until both providers verify their baselines. Rerun all jobs to restart a workflow attempt because its identity artifacts are attempt-specific.

If status shows a pending Cloud Run restore, compare its operation, target release ID, revision and image digest with the saved baseline. After resolving any in-doubt lock, run `bun run release recover` only when that pending restore matches the recorded baseline. Read status again and verify the settled release. A pending promotion or an unrelated restore requires reconciliation before running recover.

## Scratch check

Temporarily deleting the real `Verify canonical Vercel smoke` step from the cutover job made the workflow contract test fail in the verification runner, the code counterpart of the `skipSmoke` fault. Restoring the step returns both the workflow check and TLC to green.

## Keeping the model synchronized

When a covered file changes, read the shortest trace with /statechart and replay its actions against the workflow contract or release command tests. If the real pipeline permits the trace, fix the code and add or extend a test that would catch it. If the abstraction admits a transition the source rules out, fix the abstraction and preserve the invariant. For an intended pipeline change, update the model, tests, and coverage record together. Run the clean model and deliberate faults before advancing the sync commit. Use /maintain-formal-verification-skill when aligning the model after code changes.
