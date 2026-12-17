// Offline, protected main only. Observe all dispatches since this preview
// received its immutable database pin. Never select a run via commit status.
import { isDeepStrictEqual } from "node:util";
import { isSecretCreateTime } from "./database-version.mjs";
import { protectedDispatchState, readGitHubEvidence } from "./github-evidence.mjs";
import { accessTokenPattern, isUtcTimestamp } from "./inventory-evidence.mjs";
import { canonicalCoverageFlows, copyCoverageTarget } from "./preview-flow-coverage.mjs";
import { previewRunOutcome, previewRunTargetKey } from "./preview-run-jobs.mjs";
import { isPositiveGitHubId, shaPattern } from "./target.mjs";

const workflow = "workspace-e2e.yml";
const trustedPath = /^\.github\/workflows\/workspace-e2e\.yml(?:@(?:refs\/heads\/)?main)?$/;
const title = "Workspace preview E2E";
const namedAttempt = /^Workspace preview E2E ([0-9a-f]{64}) (.+)$/;
const fullSha = value => typeof value === "string" && shaPattern.test(value);

function historyScope(input) {
  const { target, workflowId, workflowSha, created, githubToken, request } = input;
  const copy = copyCoverageTarget(target);
  const now = Date.now();
  if (!copy || !fullSha(workflowSha) || !isSecretCreateTime(created) ||
      !Number.isSafeInteger(now) || Date.parse(created) > now ||
      typeof workflowId !== "string" || !isPositiveGitHubId(Number(workflowId)) ||
      String(Number(workflowId)) !== workflowId ||
      typeof githubToken !== "string" || !accessTokenPattern.test(githubToken) ||
      typeof request !== "function") return;
  const since = created.slice(0, 19) + "Z";
  const read = async path => {
    const { body, paginated } = await readGitHubEvidence(request, githubToken, "actions/" + path);
    if (paginated) throw new Error("Incomplete workflow evidence");
    return body;
  };
  return { target: copy, key: previewRunTargetKey(copy), workflowId, workflowSha, since, now, read };
}

const complete = (page, field) => {
  const items = page?.[field];
  if (Array.isArray(items) && items.length <= 100 && items.length === page.total_count) return items;
};

async function activeWorkflow({ read, workflowId }) {
  const body = await read("workflows/" + workflow);
  return body?.id === Number(workflowId) && body.path === ".github/workflows/" + workflow &&
    body.state === "active";
}

function summary(run, scope) {
  if (!isPositiveGitHubId(run?.id) || !isPositiveGitHubId(run.run_attempt) ||
      !fullSha(run.head_sha) || typeof run.display_title !== "string" || !run.display_title ||
      !isUtcTimestamp(run.created_at) || run.created_at < scope.since ||
      !isUtcTimestamp(run.run_started_at) || run.run_started_at < run.created_at ||
      !isUtcTimestamp(run.updated_at) || run.updated_at < run.run_started_at ||
      Date.parse(run.updated_at) > scope.now) return;
  const claim = {
    run_id: String(run.id), run_attempt: String(run.run_attempt),
    workflow_id: scope.workflowId, workflow_sha: run.head_sha,
  };
  const state = protectedDispatchState(run, claim, trustedPath);
  if (!state) return;
  const entry = {
    claim, state, status: run.status, title: run.display_title, path: run.path,
    created: run.created_at, started: run.run_started_at, updated: run.updated_at,
  };
  if (!entry.title.startsWith(title)) return entry;
  const match = namedAttempt.exec(entry.title);
  if (!match) return;
  const selection = canonicalCoverageFlows(match[2]);
  if (!selection || selection.kind === "none") return;
  if (match[1] === scope.key) entry.flows = selection.flows;
  return entry;
}

async function listing(scope) {
  const query = new URLSearchParams({
    branch: "main", event: "workflow_dispatch", created: ">=" + scope.since, per_page: "100",
  });
  const result = await scope.read("workflows/" + scope.workflowId + "/runs?" + query);
  const runs = complete(result, "workflow_runs");
  if (!runs) return;
  const listed = new Map();
  for (const run of runs) {
    const entry = summary(run, scope);
    if (!entry || listed.has(run.id)) return;
    listed.set(run.id, entry);
  }
  return listed;
}

async function readAttempt(scope, entry) {
  const { run_id, run_attempt } = entry.claim;
  const latest = "runs/" + run_id;
  const pinned = latest + "/attempts/" + run_attempt;
  const run = await scope.read(pinned);
  if (!isDeepStrictEqual(entry, summary(run, scope))) return;
  let state = "running";
  if (entry.state !== "active") {
    const jobs = complete(await scope.read(pinned + "/jobs?per_page=100"), "jobs");
    state = jobs && previewRunOutcome(jobs, run, scope.key, entry.flows);
    if (!state) return;
  }
  if (!isDeepStrictEqual(entry, summary(await scope.read(latest), scope))) return;
  return { target: scope.target, run_id, run_attempt, flows: entry.flows, state };
}

async function matchingAttempts(scope, entries) {
  const selected = Array.from(entries.values()).filter(entry => entry.flows &&
    (entry.state === "active" || entry.claim.workflow_sha === scope.workflowSha));
  // GitHub IDs order the first dispatch, not its most recent retry. Do not
  // break ties or infer a verdict from overlapping completed attempts.
  selected.sort((a, b) => Date.parse(b.started) - Date.parse(a.started));
  const history = [];
  let newer;
  for (const entry of selected) {
    const attempt = await readAttempt(scope, entry);
    if (!attempt) return;
    if (attempt.state === "passed" || attempt.state === "failed") {
      if (newer && entry.updated >= newer.started) return;
      newer = entry;
    }
    history.push(attempt);
  }
  return history;
}

export async function readPreviewRunHistory(input) {
  try {
    const scope = historyScope(input);
    if (!scope || !await activeWorkflow(scope)) return;
    const entries = await listing(scope);
    if (!entries) return;
    const history = await matchingAttempts(scope, entries);
    if (history && isDeepStrictEqual(entries, await listing(scope)) &&
        await activeWorkflow(scope)) return history;
  } catch {
    return undefined;
  }
}
