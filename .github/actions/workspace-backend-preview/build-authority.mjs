// Read-only proof that the current run may claim one PR's preview build.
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
// 2. a recorded approval by a configured human reviewer (`verifyApproval`);
// 3. that GitHub reports this exact run attempt active (`observeBuildAttempt`);
// 4. a fresh lease read for the PR's lease branch naming this run;
// 5. that the run attempt is still active after the lease read.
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

/** The fixed GitHub metadata paths one verification may read. */
const allowedPaths = (runId) =>
  new Set([
    "environments/workspace-backend-preview",
    `actions/runs/${runId}/approvals`,
    `actions/runs/${runId}`,
    `actions/runs/${runId}/attempts/1`,
  ]);

/**
 * Wraps the injected request: only bodiless GETs to allowed paths with
 * redirects refused, and only a bounded 200 response that was not redirected.
 */
const guardRequest = (request, runId) => {
  const paths = allowedPaths(runId);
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
 * @param {{
 *   env: Record<string, string | undefined>,
 *   desired: unknown,
 *   workflowId: unknown,
 *   githubToken: unknown,
 *   request: typeof fetch,
 *   checkReview?: (proof: unknown) => boolean,
 *   readLease: (branch: string) => Promise<unknown>,
 * }} input
 * @returns {Promise<{
 *   repository_id: string, environment_id: string, pr_number: string,
 *   workflow_id: string, run_id: string, run_attempt: string,
 *   workflow_sha: string, head_sha: string } | undefined>}
 */
export async function verifyBuildAuthority({ env, desired, workflowId, githubToken, request, readLease, checkReview } = {}) {
  try {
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
    const guarded = guardRequest(request, claim.run_id);
    const active = async () => (await observeBuildAttempt({ claim, githubToken, request: guarded })) === "active";

    // Only the fields verifyApproval reads, so nothing else in env steers it.
    const proof = await verifyApproval(
      { GITHUB_RUN_ATTEMPT: claim.run_attempt, GITHUB_RUN_ID: claim.run_id, GH_TOKEN: githubToken },
      guarded
    );
    if (checkReview !== undefined && checkReview(proof) !== true) return undefined;
    if (!(await active())) return undefined;
    const branch = canonical.branch.lease_branch;
    if (!ownsLease(await readLease(branch), claim, branch)) return undefined;
    // A cancel or rerun while the lease was read shows here.
    if (!(await active())) return undefined;
    return claim;
  } catch {
    return undefined;
  }
}
