// Read-only proofs that the current run may claim, or prepare, one PR's
// preview build.
//
// `verifyBuildAuthority` answers one question for the running controller:
// is this run the trusted preview-request workflow on protected main, on its
// first attempt, still active, approved by a named human environment
// reviewer, and holding the PR's branch lease? When every check passes it
// returns the flattened claim this run would write, in the exact shape
// `readBuildRecord` returns. Any doubt returns `undefined`; it never throws.
//
// It checks, in order, and stops at the first doubt:
// 1. the trusted context (`requireTrustedContext`), the fixed repository,
//    the first run attempt, and that the canonical `desired` environment is
//    the one `PR_NUMBER` and `HEAD_SHA` name;
// 2. a recorded approval by a configured human reviewer (`verifyApproval`),
//    then the caller's optional `checkReview` of that proof, which can only
//    refuse more;
// 3. that GitHub reports this exact run attempt active (`observeBuildAttempt`);
// 4. a fresh lease read for the PR's lease branch naming this run;
// 5. that the run attempt is still active after the lease read.
//
// `verifyPreviewRun` is the same proof without step 2, for preparing the
// proposal a human reviews before any approval exists. It takes the same
// inputs except `checkReview`, returns the same claim, never reads the
// environment or its approvals, and authorizes no build: only
// `verifyBuildAuthority` does, and it always requires the human approval.
//
// The caller injects `request` and `readLease`; there is no live default.
// Every GitHub read passes through a guard that allows only metadata GETs
// against fixed paths, refuses redirects and bounds bodies. The caller still
// owns the per-PR approval list, the inventory, the live PR read and the
// compare-and-set of the build record.
import { requireTrustedContext } from "../workspace-e2e-flows/preview-request.mjs";
import { observeBuildAttempt } from "./build-attempt.mjs";
import { decimalPattern } from "./build-record.mjs";
import { accessTokenPattern, hasStringFields, isObject, readBounded } from "./inventory-evidence.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";
import { repositoryId, verifyApproval } from "./target.mjs";

const repository = "Deskohub/deskohub-site";
const repositoryApi = `https://api.github.com/repos/${repository}/`;
const maxBodyBytes = 1024 * 1024;
const leaseKeys = ["repository", "run_id", "run_attempt", "preview_branch"];

class Refused extends Error {}

/** The run attempt paths every verification reads. */
const runPaths = (runId) => [`actions/runs/${runId}`, `actions/runs/${runId}/attempts/1`];

/** The approval paths only `verifyBuildAuthority` reads. */
const approvalPaths = (runId) => ["environments/workspace-backend-preview", `actions/runs/${runId}/approvals`];

/**
 * Wraps the injected request: only bodiless GETs to allowed paths with
 * redirects refused, and only a bounded 200 response that was not redirected.
 */
const guardRequest = (request, allowed) => {
  const paths = new Set(allowed);
  return async (url, init = {}) => {
    if (typeof url !== "string" || !url.startsWith(repositoryApi)) throw new Refused();
    const parsed = new URL(url);
    if (
      parsed.origin !== "https://api.github.com" ||
      parsed.search !== "" ||
      parsed.hash !== "" ||
      !paths.has(parsed.pathname.slice(`/repos/${repository}/`.length)) ||
      (init.method !== undefined && init.method !== "GET") ||
      init.body !== undefined ||
      init.redirect !== "error"
    ) {
      throw new Refused();
    }
    const response = await request(url, { ...init, method: "GET", redirect: "error" });
    if (!(response instanceof Response) || response.redirected || response.status !== 200) {
      await response?.body?.cancel?.().catch(() => {});
      throw new Refused();
    }
    const bytes = await readBounded(response, maxBodyBytes, "body");
    return new Response(bytes, { status: 200, headers: { "content-type": "application/json" } });
  };
};

/** The lease names this repository, this run's first attempt and the branch. */
const ownsLease = (lease, claim, branch) =>
  hasStringFields(lease, leaseKeys) &&
  lease.repository === repository &&
  lease.run_id === claim.run_id &&
  lease.run_attempt === claim.run_attempt &&
  lease.preview_branch === branch;

/**
 * Step 1: the trusted context, inputs and canonical environment, before any
 * read. Returns the claim and the guarded request, or `undefined`. Throws
 * when `requireTrustedContext` does; callers catch.
 */
const prepareRun = ({ env, desired, workflowId, githubToken, request, readLease }, approvals) => {
  if (typeof request !== "function" || typeof readLease !== "function" || !isObject(env)) return undefined;
  requireTrustedContext(env);
  if (
    env.GITHUB_REPOSITORY !== repository ||
    env.GITHUB_RUN_ATTEMPT !== "1" ||
    typeof env.GITHUB_RUN_ID !== "string" ||
    !decimalPattern.test(env.GITHUB_RUN_ID) ||
    typeof workflowId !== "string" ||
    !decimalPattern.test(workflowId) ||
    typeof githubToken !== "string" ||
    !accessTokenPattern.test(githubToken)
  ) {
    return undefined;
  }
  const canonical = canonicalDesired(desired);
  if (
    !canonical ||
    canonical.resources.repository_id !== String(repositoryId) ||
    canonical.resources.pr_number !== env.PR_NUMBER ||
    canonical.version.head_sha !== env.HEAD_SHA
  ) {
    return undefined;
  }
  const claim = {
    repository_id: String(repositoryId),
    environment_id: canonical.environment_id,
    pr_number: canonical.resources.pr_number,
    workflow_id: workflowId,
    run_id: env.GITHUB_RUN_ID,
    run_attempt: env.GITHUB_RUN_ATTEMPT,
    workflow_sha: env.GITHUB_WORKFLOW_SHA,
    head_sha: canonical.version.head_sha,
  };
  const paths = [...runPaths(claim.run_id), ...(approvals ? approvalPaths(claim.run_id) : [])];
  return { claim, branch: canonical.branch.lease_branch, githubToken, readLease, guarded: guardRequest(request, paths) };
};

/** Steps 3 to 5: the attempt active before and after a lease read naming it. */
const holdsActiveLease = async ({ claim, branch, githubToken, readLease, guarded }) => {
  const active = async () => (await observeBuildAttempt({ claim, githubToken, request: guarded })) === "active";
  if (!(await active())) return false;
  if (!ownsLease(await readLease(branch), claim, branch)) return false;
  // A cancel or rerun while the lease was read shows here.
  return active();
};

/**
 * @typedef {{
 *   repository_id: string, environment_id: string, pr_number: string,
 *   workflow_id: string, run_id: string, run_attempt: string,
 *   workflow_sha: string, head_sha: string }} BuildClaim
 */

/**
 * @param {{
 *   env: Record<string, string | undefined>,
 *   desired: unknown,
 *   workflowId: unknown,
 *   githubToken: unknown,
 *   request: typeof fetch,
 *   checkReview?: (proof: unknown) => boolean,
 *   readLease: (branch: string) => Promise<unknown>,
 * }} input
 * @returns {Promise<BuildClaim | undefined>}
 */
export async function verifyBuildAuthority({ env, desired, workflowId, githubToken, request, readLease, checkReview } = {}) {
  try {
    const run = prepareRun({ env, desired, workflowId, githubToken, request, readLease }, true);
    if (!run) return undefined;
    // Only the fields verifyApproval reads, so nothing else in env steers it.
    const proof = await verifyApproval(
      { GITHUB_RUN_ATTEMPT: run.claim.run_attempt, GITHUB_RUN_ID: run.claim.run_id, GH_TOKEN: githubToken },
      run.guarded
    );
    if (checkReview !== undefined && checkReview(proof) !== true) return undefined;
    return (await holdsActiveLease(run)) ? run.claim : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The run proof of `verifyBuildAuthority` without the environment approval,
 * for read-only preparation of the proposal a human reviews. Authorizes no
 * build.
 *
 * @param {{
 *   env: Record<string, string | undefined>,
 *   desired: unknown,
 *   workflowId: unknown,
 *   githubToken: unknown,
 *   request: typeof fetch,
 *   readLease: (branch: string) => Promise<unknown>,
 * }} input
 * @returns {Promise<BuildClaim | undefined>}
 */
export async function verifyPreviewRun({ env, desired, workflowId, githubToken, request, readLease } = {}) {
  try {
    const run = prepareRun({ env, desired, workflowId, githubToken, request, readLease }, false);
    if (!run) return undefined;
    return (await holdsActiveLease(run)) ? run.claim : undefined;
  } catch {
    return undefined;
  }
}
