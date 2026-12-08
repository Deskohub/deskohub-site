# Deskohub issue pool

GitHub issues in `Deskohub/deskohub-site` are the shared backlog. The pool runs as T3 Code workflows from the `issue-pool-dispatcher` package, configured by `issue-pool.config.ts` at the repository root. T3's workflow engine holds the pool state: step journals, run keys, `store`, typed agent results, and approval questions. There is no systemd timer, lock file, or SQLite state.

`issue-pool workflow install` registers three workflows named after `workflow.name` (`deskohub-issue-pool`):

- `deskohub-issue-pool-intake` runs every 30 minutes. It checks the repository ID, the Deskohub organization owner, and the git origin. Then it runs the PostHog, Vercel, and nightly E2E collectors, files or updates at most three issues per pass, and starts approval and worker runs up to the free agent capacity.
- `deskohub-issue-pool-approval` handles `approval-needed` issues. A decide agent classifies the issue as `agent-decision` or `human-required` and submits a typed verdict. An explicit Council consensus is recorded on the issue, and the labels move to `planned`. Otherwise T3 asks Filip to approve, reject, or defer, and the verdict is shown with the question.
- `deskohub-issue-pool-worker` starts a `$full-send` worker for an enrolled issue in a worktree from `origin/main`. It adds the `pool:claimed` label and links the thread to the issue. The worker keeps its pool place until it submits its result.

Workers and decide agents share `admission.maxWorkers` places. A run starts an agent only when the host has enough memory, disk, and load headroom.

Nightly intake reads GitHub's case-failure annotations on trusted bot-dispatched Workspace runs from `main`. `parseAnnotation` in `issue-pool.config.ts` accepts known diagnostic codes from `apps/deskohub-workspace/e2e/diagnostic-codes.ts`, plus timeouts that name a case and step. Use the [failure triage guide](../../deskohub-workspace-e2e/references/failure-triage.md) for launcher, setup, and unclassified failures. Those failures stay in GitHub Actions for manual triage because the failing job alone can represent several distinct fixes.

The pool checks issue and comment authors by immutable GitHub account ID (`trustedAuthors`). Filip (`totalolage`, ID `41711263`) is the maintainer. The reporter bot (ID `366103229`) authors filed issues. GitHub calls run with the environment from `/home/dev/.config/issue-pool/issue-pool.env`, which can hold the GitHub App credentials.

## Install or update

T3 Code loads `issue-pool.config.ts` with Node type stripping, outside Bun. The config and everything it imports must be Node-loadable ESM with explicit `.ts` extensions on relative imports, and must not import `effect` or `bun:*`. Keep the config's E2E import on `diagnostic-codes.ts`, which has no imports, not on `errors.ts`.

1. Turn on Settings → Labs → Workflows in T3 Code if `t3 workflow list` reports that workflows are off.
2. From the Deskohub checkout on the T3 host, run `bunx issue-pool workflow install --config issue-pool.config.ts --project .`. It loads the generated file under plain Node and refuses to install if loading fails, a forbidden import appears, or no workflow registers. Otherwise it writes `~/.t3/workflows/deskohub-issue-pool.ts`. Use `bunx issue-pool workflow render` to print the file without installing it.
3. Restart the T3 Code server after you change the config or upgrade the package. T3 reloads workflow files but not the modules they import.
4. Check that `t3 workflow list` and the Workflows page show the three workflows with no loader errors.

A package upgrade that changes the workflow version needs a drain first. Answer or cancel the pool's waiting and paused runs (`t3 workflow list`, `t3 workflow cancel <run>`), then install and restart.

## Approvals and cutover

Answer approval questions on T3's Workflows page or with `t3 workflow questions --kind approval`. A decision is settled for one `approval-needed` labeled event. To ask again, remove the label and add it back.

When moving from the 0.1 systemd timer, clear any `awaiting-approval` labels. Parked issues keep `approval-needed` and need the label re-added to start a fresh approval run. Then disable the legacy timer with `systemctl --user disable --now deskohub-issue-pool.timer`. To roll back, cancel the pool's unfinished runs, delete `~/.t3/workflows/deskohub-issue-pool.ts`, remove the claim label from issues whose worker you cancelled, pin `issue-pool-dispatcher` back to the 0.1 commit, and re-enable the timer.
