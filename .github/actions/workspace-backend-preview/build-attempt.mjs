// Read-only GitHub check of one claimed Workspace preview build attempt.
//
// `observeBuildAttempt` answers whether the exact GitHub Actions run attempt
// a per-PR build claim names is still `active`, has `completed`, or is
// `unknown`. The caller owns the claim: it comes from the PR's own atomic
// state, and the caller has already bound it to the PR, its head and its
// environment. This module proves only GitHub's side of it: that the run is
// the claimed attempt of the trusted preview-request workflow, dispatched on
// main at the claimed workflow SHA in this repository.
//
// It reads, in order, and stops at the first doubt:
// 1. the pinned attempt (`/actions/runs/{run}/attempts/{attempt}`);
// 2. the run itself, which must still be on the claimed attempt, so no
//    rerun has replaced it, and must agree with the attempt.
//
// It reports `completed` only when both reads prove the same identity and
// the same terminal status with a known conclusion, and `active` only when
// both prove the same identity still queued or running. Every other answer
// is `unknown`: a newer or older attempt, a race between the two reads, a
// missing or failed read, a redirect, an oversized or malformed body, or a
// status or conclusion GitHub does not document. A failed read never means
// idle, and `completed` authorizes nothing: the caller decides what a
// finished build releases. Requests are GET only against the fixed GitHub
// API; no token, URL or response value leaves this module.
import { claimKeys } from "./inventory-scope.mjs";
import { environmentIdPattern } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { accessTokenPattern, isObject } from "./inventory-evidence.mjs";
import { protectedDispatchState, readGitHubEvidence } from "./github-evidence.mjs";
import { repositoryId, shaPattern } from "./target.mjs";

const workflowPath = /^\.github\/workflows\/workspace-preview-request\.yml(?:@(?:refs\/heads\/)?main)?$/;
const integer = /^[1-9][0-9]{0,14}$/;

const validClaim = (claim) =>
  isObject(claim) &&
  claimKeys.every((field) => typeof claim[field] === "string") &&
  integer.test(claim.run_id) &&
  integer.test(claim.run_attempt) &&
  integer.test(claim.workflow_id) &&
  shaPattern.test(claim.workflow_sha) &&
  shaPattern.test(claim.head_sha) &&
  environmentIdPattern.test(claim.environment_id) &&
  integer.test(claim.pr_number) &&
  claim.repository_id === String(repositoryId);

const runState = (run, claim) => protectedDispatchState(run, claim, workflowPath);

/**
 * @param {{ claim: Record<string, string>, githubToken: string, request?: typeof fetch }} input
 * @returns {Promise<"active" | "completed" | "unknown">}
 */
export async function observeBuildAttempt(input) {
  const state = await readAttemptState(input);
  return state === "active" || state === "unknown" ? state : "completed";
}

// Unlike a wait for idleness, admission to the E2E run needs positive
// evidence that its authorized controller completed successfully.
export async function successfulPreviewController(input) {
  if (typeof input?.request !== "function") return false;
  return await readAttemptState(input, true) === "completed:success";
}

async function readAttemptState({ claim, githubToken, request = fetch } = {}, complete = false) {
  if (!validClaim(claim) || typeof githubToken !== "string" || !accessTokenPattern.test(githubToken)) {
    return "unknown";
  }
  try {
    const runPath = `actions/runs/${claim.run_id}`;
    const pinned = await readGitHubEvidence(request, githubToken, `${runPath}/attempts/${claim.run_attempt}`);
    if (complete && pinned.paginated) return "unknown";
    const attempt = runState(pinned.body, claim);
    if (!attempt) return "unknown";
    // Read after the attempt: a rerun or progress since shows here.
    const latest = await readGitHubEvidence(request, githubToken, runPath);
    if (complete && latest.paginated) return "unknown";
    const current = runState(latest.body, claim);
    if (current !== attempt) return "unknown";
    return attempt;
  } catch {
    return "unknown";
  }
}
