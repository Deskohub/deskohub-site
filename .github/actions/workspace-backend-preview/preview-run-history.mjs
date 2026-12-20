// Offline, protected main only. Observe all dispatches since this preview
// received its immutable database pin. Never select a run via commit status.
import { isDeepStrictEqual } from "node:util";
import { isSecretCreateTime } from "./database-version.mjs";
import { protectedDispatchState, readGitHubEvidence } from "./github-evidence.mjs";
import { accessTokenPattern, evidenceDigest, isUtcTimestamp } from "./inventory-evidence.mjs";
import { canonicalCoverageFlows, copyCoverageTarget } from "./preview-flow-coverage.mjs";
import { runPageLengths, runPageSize } from "./preview-run-pages.mjs";
import { activePreviewWorkflow, previewRunName, previewRunOutcome, previewRunTargetKey, previewWorkflow, previewWorkflowPath } from "./preview-run-jobs.mjs";
import { isGitHubIdString, isPositiveGitHubId, shaPattern } from "./target.mjs";

const namedAttempt = /^Workspace preview E2E ([0-9a-f]{64}) (.+)$/;
const fullSha = value => typeof value === "string" && shaPattern.test(value);

function historyScope(input) {
  const { target, workflowId, workflowSha, created, githubToken, request } = input;
  const copy = copyCoverageTarget(target);
  const now = Date.now();
  if (!copy || !fullSha(workflowSha) || !isSecretCreateTime(created) ||
      !Number.isSafeInteger(now) || Date.parse(created) > now ||
      !isGitHubIdString(workflowId) ||
      typeof githubToken !== "string" || !accessTokenPattern.test(githubToken) ||
      typeof request !== "function") return;
  const since = created.slice(0, 19) + "Z";
  const page = path => readGitHubEvidence(request, githubToken, "actions/" + path);
  const read = async path => {
    const { body, paginated } = await page(path);
    if (paginated) throw new Error("Incomplete workflow evidence");
    return body;
  };
  return { target: copy, key: previewRunTargetKey(copy), workflowId, workflowSha, since, now, read, page };
}

const complete = (page, field) => {
  const items = page?.[field];
  if (Array.isArray(items) && items.length <= 100 && items.length === page.total_count) return items;
};

async function activeWorkflow({ read, workflowId }) {
  return activePreviewWorkflow(await read("workflows/" + previewWorkflow), workflowId);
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
  const state = protectedDispatchState(run, claim, previewWorkflowPath);
  if (!state) return;
  const entry = {
    claim, state, status: run.status, title: run.display_title, path: run.path,
    created: run.created_at, started: run.run_started_at, updated: run.updated_at,
  };
  if (!entry.title.startsWith(previewRunName)) return entry;
  const match = namedAttempt.exec(entry.title);
  if (!match) return;
  const selection = canonicalCoverageFlows(match[2]);
  if (!selection || selection.kind === "none") return;
  if (match[1] === scope.key) entry.flows = selection.flows;
  return entry;
}

// The first page fixes the total. Later pages come only from this same scoped
// URL with a page number; Link targets are never followed. A Link header must
// be present exactly when the listing spans several pages.
async function listedRuns(scope) {
  const query = new URLSearchParams({
    branch: "main", event: "workflow_dispatch", created: ">=" + scope.since, per_page: String(runPageSize),
  });
  const path = "workflows/" + scope.workflowId + "/runs?" + query;
  const first = await scope.page(path);
  const total = first.body?.total_count;
  const lengths = runPageLengths(total);
  if (!lengths) return;
  const runs = [];
  for (const [index, length] of lengths.entries()) {
    const { body, paginated } = index ? await scope.page(path + "&page=" + (index + 1)) : first;
    const items = body?.workflow_runs;
    if (paginated !== lengths.length > 1 || body?.total_count !== total ||
        !Array.isArray(items) || items.length !== length) return;
    runs.push(...items);
  }
  return runs;
}

async function listing(scope) {
  const runs = await listedRuns(scope);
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

// Map equality ignores insertion order. Both listings must agree on order too.
const sameListing = (first, second) => second instanceof Map && isDeepStrictEqual([...first], [...second]);

// Titles only locate a candidate. The job proofs decide actual coverage.
// Keep the dispatch key stable across a flow edit, main change, retry and
// status update. None of those proves a previously lost dispatch arrived.
export const previewHistoryDigest = (key, ids) =>
  evidenceDigest(["workspace-preview-run-history/v1", key, [...ids].sort()]);

function coverageHistory(scope, entries, runs) {
  const started = new Map();
  for (const entry of entries.values()) {
    if (entry.flows) started.set(entry.claim.run_id, entry.created);
  }
  const historyDigest = previewHistoryDigest(scope.key, started.keys());
  return { runs, historyDigest, started };
}

export async function readPreviewCoverageHistory(input) {
  try {
    const scope = historyScope(input);
    if (!scope || !await activeWorkflow(scope)) return;
    const entries = await listing(scope);
    if (!entries) return;
    const history = await matchingAttempts(scope, entries);
    if (history && sameListing(entries, await listing(scope)) &&
        await activeWorkflow(scope)) return coverageHistory(scope, entries, history);
  } catch {
    return undefined;
  }
}

export async function readPreviewRunHistory(input) {
  return (await readPreviewCoverageHistory(input))?.runs;
}
