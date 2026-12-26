// Narrow read access shared by the preview controller and the separate
// E2E run that checks its completed handoff. No claim is issued here.
import { successfulPreviewController } from "./build-attempt.mjs";
import { hasStringFields, readBounded } from "./inventory-evidence.mjs";
import { repository, verifyApproval } from "./target.mjs";

const repositoryApi = `https://api.github.com/repos/${repository}/`;
const maxBodyBytes = 1024 * 1024;
const leaseKeys = ["repository", "run_id", "run_attempt", "preview_branch"];

class Refused extends Error {}

/** The run attempt paths every verification reads. */
const runPaths = (runId) => [`actions/runs/${runId}`, `actions/runs/${runId}/attempts/1`];

/** Only the protected request reads its human approval history. */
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

/** The lease names this repository, the exact run and attempt and the branch. */
export const ownsPreviewLease = (lease, claim, branch) =>
  hasStringFields(lease, leaseKeys) &&
  lease.repository === repository &&
  lease.run_id === claim.run_id &&
  lease.run_attempt === claim.run_attempt &&
  lease.preview_branch === branch;

export function controllerReader(request, runId, approvals) {
  const paths = [...runPaths(runId), ...(approvals ? approvalPaths(runId) : [])];
  return guardRequest(request, paths);
}

// The preview request has handed the branch to the E2E run. Revalidate
// the saved first-attempt approval independently of the new lease holder.
export async function successfulApprovedRequest({ claim, githubToken, request }) {
  if (claim?.run_attempt !== "1" || typeof request !== "function" ||
      !await successfulPreviewController({ claim, githubToken, request })) return false;
  const guarded = guardRequest(request, approvalPaths(claim.run_id));
  await verifyApproval({
    GITHUB_RUN_ATTEMPT: claim.run_attempt, GITHUB_RUN_ID: claim.run_id, GH_TOKEN: githubToken,
  }, guarded);
  return successfulPreviewController({ claim, githubToken, request });
}
