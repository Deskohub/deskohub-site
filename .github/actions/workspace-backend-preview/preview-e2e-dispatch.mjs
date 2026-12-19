// Only the protected controller can ask for a dispatch. An ambiguous
// reply, including a run that started but cannot be verified, is never
// replayed. Keep the two GitHub credentials and all response bodies here.
import { decimalPattern } from "./build-record.mjs";
import { types } from "node:util";
import { immutableOrigin } from "./discover-vercel.mjs";
import { protectedDispatchState, readGitHubEvidence } from "./github-evidence.mjs";
import { hexDigestPattern } from "./immutable-record.mjs";
import { requestableRef } from "./inventory-scope.mjs";
import {
  copyDataFields,
  distinctAccessTokens,
  hasExactKeys,
  isObject,
  parseJson,
  readBounded,
} from "./inventory-evidence.mjs";
import { canonicalCoverageFlows, copyCoverageTarget } from "./preview-flow-coverage.mjs";
import { activePreviewWorkflow, previewRunName, previewRunTargetKey, previewWorkflow, previewWorkflowPath } from "./preview-run-jobs.mjs";
import { isGitHubIdString, isPositiveGitHubId, repository, shaPattern } from "./target.mjs";

const inputFields = Object.freeze([
  "target", "headRef", "origin", "flows", "workflowId", "workflowSha", "historyDigest",
  "intentGeneration", "githubToken", "dispatchToken", "request", "authorize",
]);
const repositoryApi = `https://api.github.com/repos/${repository}/`;
const repositoryWeb = `https://github.com/${repository}/`;
const replyFields = Object.freeze(["workflow_run_id", "run_url", "html_url"]);
const maxReplyBytes = 64 * 1024;
const requestTimeoutMs = 15_000;

const strictOrigin = (value) => {
  try {
    return typeof value === "string" && immutableOrigin(value) === value;
  } catch {
    return false;
  }
};

const selectionFields = Object.freeze([
  "target", "headRef", "origin", "flows", "workflowId", "workflowSha", "historyDigest", "intentGeneration",
]);

/**
 * The validated E2E selection of a copied record and the exact workflow
 * inputs and run title a dispatch carries, or `undefined`. Pure: the caller
 * passes values already copied from plain own data fields.
 */
export function previewDispatchSelection(copy) {
  const target = copyCoverageTarget(copy.target);
  const selection = canonicalCoverageFlows(copy.flows);
  const { headRef, origin, flows, workflowId, workflowSha, historyDigest, intentGeneration } = copy;
  if (
    !target ||
    !selection ||
    selection.kind === "none" ||
    typeof headRef !== "string" ||
    !requestableRef(headRef) ||
    !strictOrigin(origin) ||
    !isGitHubIdString(workflowId) ||
    typeof workflowSha !== "string" ||
    !shaPattern.test(workflowSha) ||
    workflowSha === target.head_sha ||
    typeof historyDigest !== "string" ||
    !hexDigestPattern.test(historyDigest) ||
    typeof intentGeneration !== "string" || !decimalPattern.test(intentGeneration)
  ) {
    return undefined;
  }
  const key = previewRunTargetKey(target);
  return Object.freeze({
    ...Object.fromEntries(selectionFields.map((field) => [field, copy[field]])),
    target,
    title: `${previewRunName} ${key} ${flows}`,
    inputs: Object.freeze({
      sha: target.head_sha,
      url: origin,
      ref: headRef,
      flows,
      preview_pr: target.pr_number,
      preview_deployment: target.deployment_id,
      preview_generation: target.generation,
      preview_target: key,
      preview_history: historyDigest,
      preview_intent: intentGeneration,
    }),
  });
}

/** The validated, copied dispatch, or `undefined`. Synchronous: no await before the copy. */
function dispatchScope(input) {
  if (types.isProxy(input)) return undefined;
  const copy = copyDataFields(input, inputFields);
  if (!copy) return undefined;
  const selection = previewDispatchSelection(copy);
  if (
    !selection ||
    !distinctAccessTokens([copy.githubToken, copy.dispatchToken]) ||
    typeof copy.request !== "function" ||
    typeof copy.authorize !== "function"
  ) {
    return undefined;
  }
  return Object.freeze({
    ...copy,
    ...selection,
    body: JSON.stringify({ ref: "main", inputs: selection.inputs }),
  });
}

/** One complete, unpaginated GitHub read with a read-only token, or `undefined`. */
export const readCompleteGitHubEvidence = async (request, githubToken, path) => {
  const { body, paginated } = await readGitHubEvidence(request, githubToken, path);
  return paginated ? undefined : body;
};

const read = (scope, path) => readCompleteGitHubEvidence(scope.request, scope.githubToken, path);

/** Whether the reviewed workflow is active and protected main is at the reviewed SHA. Throws on a failed read. */
export async function trustedPreviewWorkflow(request, githubToken, workflowId, workflowSha) {
  const workflow = await readCompleteGitHubEvidence(request, githubToken, "actions/workflows/" + previewWorkflow);
  if (!activePreviewWorkflow(workflow, workflowId)) return false;
  const branch = await readCompleteGitHubEvidence(request, githubToken, "branches/main");
  return isObject(branch) && branch.name === "main" && branch.protected === true &&
    isObject(branch.commit) && branch.commit.sha === workflowSha;
}

const trustedWorkflow = (scope) =>
  trustedPreviewWorkflow(scope.request, scope.githubToken, scope.workflowId, scope.workflowSha);

/** The run ID GitHub's dispatch reply names, or `undefined`. */
async function dispatch(scope) {
  const url = `${repositoryApi}actions/workflows/${scope.workflowId}/dispatches`;
  const { request } = scope;
  let response;
  try {
    response = await request(url, {
      method: "POST",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${scope.dispatchToken}`,
        "Content-Type": "application/json",
        "User-Agent": "Deskohub-Workspace-Preview",
        "X-GitHub-Api-Version": "2026-03-10",
      },
      body: scope.body,
      redirect: "error",
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
  } catch {
    return undefined;
  }
  if (!(response instanceof Response)) return undefined;
  if (response.redirected || response.status !== 200 || (response.url !== "" && response.url !== url)) {
    await response.body?.cancel().catch(() => {});
    return undefined;
  }
  const reply = parseJson(await readBounded(response, maxReplyBytes, "dispatch"), "dispatch");
  if (!isObject(reply) || !hasExactKeys(reply, replyFields)) return undefined;
  const id = reply.workflow_run_id;
  if (!isPositiveGitHubId(id) || reply.run_url !== `${repositoryApi}actions/runs/${id}` ||
      reply.html_url !== `${repositoryWeb}actions/runs/${id}`) return undefined;
  return String(id);
}

/** Whether the started run is this scope's first, active, protected dispatch. */
async function startedRun(scope, runId) {
  const run = await read(scope, `actions/runs/${runId}`);
  const claim = { run_id: runId, run_attempt: "1", workflow_id: scope.workflowId, workflow_sha: scope.workflowSha };
  return protectedDispatchState(run, claim, previewWorkflowPath) === "active" && run.display_title === scope.title;
}

async function send(scope) {
  if (!await trustedWorkflow(scope)) return undefined;
  const { authorize } = scope;
  if (await authorize() !== true || !await trustedWorkflow(scope)) return undefined;
  const runId = await dispatch(scope);
  if (!runId || !await startedRun(scope, runId) || !await trustedWorkflow(scope)) return undefined;
  return Object.freeze({ run_id: runId });
}

/**
 * @param {unknown} input See the module comment.
 * @returns {Promise<Readonly<{ run_id: string }> | undefined>}
 */
export async function dispatchPreviewE2E(input) {
  try {
    const scope = dispatchScope(input);
    return scope ? await send(scope) : undefined;
  } catch {
    return undefined;
  }
}
