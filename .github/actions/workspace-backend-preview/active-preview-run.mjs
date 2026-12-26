// Read-only proof, inside a running Workspace E2E job, that this job's run
// attempt is the active protected dispatch of one exact preview selection.
//
// `verifyActivePreviewRun(input)` resolves `true` only when every check
// passes and `false` on any doubt. It never throws or logs. `input` has
// exactly these plain own data fields, copied once before any read:
// - `env`: the job's GitHub context, a plain object whose selected
//   `GITHUB_*` and `WORKSPACE_PREVIEW_MODE` fields are own data strings;
//   other fields are ignored. It must be the on-demand `workspace-e2e.yml`
//   workflow dispatched on protected main of this repository at
//   `workflowSha`, as run `runId` attempt `attempt`;
// - `inputs`: the workflow's dispatch inputs, exactly the ten string fields
//   `dispatchPreviewE2E` sends and equal to what it would send for the
//   selection below;
// - `target`, `headRef`, `origin`, `flows`, `workflowId`, `workflowSha`,
//   `historyDigest`, `intentGeneration`: the selection, validated exactly as
//   the sender validates it;
// - `runId`, `attempt`: canonical GitHub ID strings;
// - `githubToken`: a read-only token; `request`: the injected fetch. There
//   is no default for either and no fallback to `process.env` or `fetch`.
//
// It then reads, stopping at the first doubt: the active workflow and
// protected main at `workflowSha`; the pinned attempt and the run, both the
// active protected dispatch of this attempt with the same workflow, path,
// title, timestamps and status; and the workflow and main again. The caller
// owns the original intent, the returned run ID, publication, demand, the
// branch lease and human approvals.
import { isDeepStrictEqual, types } from "node:util";
import { protectedDispatchState } from "./github-evidence.mjs";
import { accessTokenPattern, copyDataFields, isUtcTimestamp } from "./inventory-evidence.mjs";
import {
  previewDispatchSelection,
  readCompleteGitHubEvidence,
  trustedPreviewWorkflow,
} from "./preview-e2e-dispatch.mjs";
import { previewWorkflow, previewWorkflowPath } from "./preview-run-jobs.mjs";
import { isGitHubIdString, ownerId, repository, repositoryId } from "./target.mjs";

const inputFields = Object.freeze([
  "env", "inputs", "target", "headRef", "origin", "flows", "workflowId", "workflowSha",
  "historyDigest", "intentGeneration", "runId", "attempt", "githubToken", "request",
]);
const dispatchInputFields = Object.freeze([
  "sha", "url", "ref", "flows", "preview_pr", "preview_deployment", "preview_generation",
  "preview_target", "preview_history", "preview_intent",
]);
export const previewRunEnvKeys = Object.freeze([
  "GITHUB_EVENT_NAME", "GITHUB_REPOSITORY", "GITHUB_REPOSITORY_ID", "GITHUB_REPOSITORY_OWNER_ID",
  "GITHUB_REF", "GITHUB_REF_PROTECTED", "GITHUB_WORKFLOW_REF", "GITHUB_SHA", "GITHUB_WORKFLOW_SHA",
  "GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT", "WORKSPACE_PREVIEW_MODE",
]);
const mainRef = "refs/heads/main";
const workflowRef = `${repository}/.github/workflows/${previewWorkflow}@${mainRef}`;

const plain = (value) =>
  typeof value === "object" && value !== null && !types.isProxy(value) &&
  Object.getPrototypeOf(value) === Object.prototype;

/** The selected own data string fields of a plain env record; other fields are ignored. */
function copyEnv(env) {
  if (!plain(env)) return undefined;
  const copy = {};
  for (const name of previewRunEnvKeys) {
    const field = Object.getOwnPropertyDescriptor(env, name);
    if (!field || !Object.hasOwn(field, "value") || typeof field.value !== "string") return undefined;
    copy[name] = field.value;
  }
  return copy;
}

/** A plain record of exactly the ten dispatch inputs, all strings. */
function copyDispatchInputs(inputs) {
  if (!plain(inputs)) return undefined;
  const copy = copyDataFields(inputs, dispatchInputFields);
  return copy && dispatchInputFields.every((name) => typeof copy[name] === "string") ? copy : undefined;
}

export function previewRunEvent(env, inputs) {
  const workflow = copyEnv(env);
  const selection = copyDispatchInputs(inputs);
  if (workflow && selection) return { env: workflow, inputs: selection };
}

/** The validated snapshot, or `undefined`. Synchronous: nothing is read before the copy. */
function runScope(input) {
  if (!plain(input)) return undefined;
  const copy = copyDataFields(input, inputFields);
  if (!copy) return undefined;
  const env = copyEnv(copy.env);
  const inputs = copyDispatchInputs(copy.inputs);
  const selection = previewDispatchSelection(copy);
  const { runId, attempt, githubToken, request } = copy;
  if (
    !env || !inputs || !selection ||
    !isDeepStrictEqual(inputs, { ...selection.inputs }) ||
    !isGitHubIdString(runId) || !isGitHubIdString(attempt) ||
    typeof githubToken !== "string" || !accessTokenPattern.test(githubToken) ||
    typeof request !== "function" ||
    env.WORKSPACE_PREVIEW_MODE !== "on-demand" ||
    env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
    env.GITHUB_REPOSITORY !== repository ||
    env.GITHUB_REPOSITORY_ID !== String(repositoryId) ||
    env.GITHUB_REPOSITORY_OWNER_ID !== String(ownerId) ||
    env.GITHUB_REF !== mainRef ||
    env.GITHUB_REF_PROTECTED !== "true" ||
    env.GITHUB_WORKFLOW_REF !== workflowRef ||
    env.GITHUB_SHA !== selection.workflowSha ||
    env.GITHUB_WORKFLOW_SHA !== selection.workflowSha ||
    env.GITHUB_RUN_ID !== runId ||
    env.GITHUB_RUN_ATTEMPT !== attempt
  ) {
    return undefined;
  }
  return Object.freeze({
    workflowId: selection.workflowId,
    workflowSha: selection.workflowSha,
    title: selection.title,
    runId,
    attempt,
    githubToken,
    request,
  });
}

/** The fields both reads of the active attempt must agree on, or `undefined`. */
function activeAttempt(run, scope, now) {
  const claim = {
    run_id: scope.runId, run_attempt: scope.attempt,
    workflow_id: scope.workflowId, workflow_sha: scope.workflowSha,
  };
  if (protectedDispatchState(run, claim, previewWorkflowPath) !== "active" ||
      run.display_title !== scope.title) return undefined;
  const { created_at, run_started_at, updated_at } = run;
  if (!isUtcTimestamp(created_at) || !isUtcTimestamp(run_started_at) || !isUtcTimestamp(updated_at) ||
      created_at > run_started_at || run_started_at > updated_at || Date.parse(updated_at) > now) return undefined;
  return {
    id: run.id, run_attempt: run.run_attempt, workflow_id: run.workflow_id, path: run.path,
    head_sha: run.head_sha, title: run.display_title, status: run.status,
    created_at, run_started_at, updated_at,
  };
}

async function verify(scope) {
  const { request, githubToken, workflowId, workflowSha, runId, attempt } = scope;
  const trusted = () => trustedPreviewWorkflow(request, githubToken, workflowId, workflowSha);
  if (!await trusted()) return false;
  const now = Date.now();
  const pinned = activeAttempt(
    await readCompleteGitHubEvidence(request, githubToken, `actions/runs/${runId}/attempts/${attempt}`), scope, now);
  if (!pinned) return false;
  const latest = activeAttempt(await readCompleteGitHubEvidence(request, githubToken, `actions/runs/${runId}`), scope, now);
  return isDeepStrictEqual(pinned, latest) && await trusted();
}

/**
 * @param {unknown} input See the module comment.
 * @returns {Promise<boolean>}
 */
export async function verifyActivePreviewRun(input) {
  try {
    const scope = runScope(input);
    return scope ? (await verify(scope)) === true : false;
  } catch {
    return false;
  }
}
