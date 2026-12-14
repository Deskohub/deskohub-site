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
import { environmentIdPattern } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { accessTokenPattern, fail, isObject, parseJson, readBounded } from "./inventory-evidence.mjs";
import { ownerId, repositoryId, shaPattern } from "./target.mjs";
const runsApi = "https://api.github.com/repos/Deskohub/deskohub-site/actions/runs";
const workflowPath = /^\.github\/workflows\/workspace-preview-request\.yml(?:@(?:refs\/heads\/)?main)?$/;
const integer = /^[1-9][0-9]{0,14}$/;
const maxBodyBytes = 1024 * 1024;
const requestTimeoutMs = 15_000;

const activeStatuses = new Set(["queued", "in_progress", "waiting", "requested", "pending"]);
const conclusions = new Set([
  "success",
  "failure",
  "cancelled",
  "timed_out",
  "neutral",
  "skipped",
  "stale",
  "action_required",
  "startup_failure",
]);

const claimFields = [
  "run_id",
  "run_attempt",
  "workflow_id",
  "workflow_sha",
  "head_sha",
  "environment_id",
  "pr_number",
  "repository_id",
];

const validClaim = (claim) =>
  isObject(claim) &&
  claimFields.every((field) => typeof claim[field] === "string") &&
  integer.test(claim.run_id) &&
  integer.test(claim.run_attempt) &&
  integer.test(claim.workflow_id) &&
  shaPattern.test(claim.workflow_sha) &&
  shaPattern.test(claim.head_sha) &&
  environmentIdPattern.test(claim.environment_id) &&
  integer.test(claim.pr_number) &&
  claim.repository_id === String(repositoryId);

const read = async (request, githubToken, url) => {
  let response;
  try {
    response = await request(url, {
      method: "GET",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${githubToken}`,
        "User-Agent": "Deskohub-Workspace-Preview-Build",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      redirect: "error",
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
  } catch {
    return fail("request");
  }
  if (!(response instanceof Response) || response.redirected || response.status !== 200) {
    await response?.body?.cancel?.().catch(() => {});
    return fail("status");
  }
  return parseJson(await readBounded(response, maxBodyBytes, "body"), "body");
};

/** The run's state when it is the claimed run of the trusted workflow, else undefined. */
const runState = (run, claim) => {
  if (
    !isObject(run) ||
    !Number.isSafeInteger(run.id) ||
    String(run.id) !== claim.run_id ||
    !Number.isSafeInteger(run.run_attempt) ||
    String(run.run_attempt) !== claim.run_attempt ||
    !Number.isSafeInteger(run.workflow_id) ||
    String(run.workflow_id) !== claim.workflow_id ||
    typeof run.path !== "string" ||
    !workflowPath.test(run.path) ||
    run.event !== "workflow_dispatch" ||
    run.head_branch !== "main" ||
    run.head_sha !== claim.workflow_sha ||
    !isObject(run.repository) ||
    run.repository.id !== repositoryId ||
    !isObject(run.repository.owner) ||
    run.repository.owner.id !== ownerId ||
    !isObject(run.head_repository) ||
    run.head_repository.id !== repositoryId ||
    !isObject(run.head_repository.owner) ||
    run.head_repository.owner.id !== ownerId
  ) return undefined;
  if (activeStatuses.has(run.status) && run.conclusion === null) return "active";
  if (run.status === "completed" && conclusions.has(run.conclusion)) return `completed:${run.conclusion}`;
  return undefined;
};

/**
 * @param {{ claim: Record<string, string>, githubToken: string, request?: typeof fetch }} input
 * @returns {Promise<"active" | "completed" | "unknown">}
 */
export async function observeBuildAttempt({ claim, githubToken, request = fetch } = {}) {
  if (!validClaim(claim) || typeof githubToken !== "string" || !accessTokenPattern.test(githubToken)) {
    return "unknown";
  }
  try {
    const runUrl = `${runsApi}/${claim.run_id}`;
    const attempt = runState(await read(request, githubToken, `${runUrl}/attempts/${claim.run_attempt}`), claim);
    if (!attempt) return "unknown";
    // Read after the attempt: a rerun or progress since shows here.
    const current = runState(await read(request, githubToken, runUrl), claim);
    if (current !== attempt) return "unknown";
    return attempt === "active" ? "active" : "completed";
  } catch {
    return "unknown";
  }
}
