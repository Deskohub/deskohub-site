// Protected main supplies the integration project and credentials. Only the
// three verified identifiers cross into the approval proposal.
import { discoverPreviewDeployment } from "./discover-vercel.mjs";
import { discoverPreviewBranch } from "./discover-neon.mjs";
import { accessTokenPattern, fail, isString, readBounded } from "./inventory-evidence.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";
import { canonicalRef, projectIdPattern } from "./target.mjs";

// The existing exact-target verifiers consume Response.json(). Bound their
// metadata first and preserve GitHub pagination and Vercel's alias 404.
export const boundedMetadata = (request) => async (input, init) => {
  const response = await request(input, init);
  if (!(response instanceof Response) || response.redirected || response.status !== 200) {
    await response?.body?.cancel?.().catch(() => {});
    const url = new URL(input);
    if (response instanceof Response && !response.redirected && response.status === 404 &&
        url.origin === "https://api.vercel.com" && url.pathname.startsWith("/v4/aliases/")) {
      return new Response(null, { status: 404 });
    }
    fail("metadata-unavailable");
  }
  const bytes = await readBounded(response, 2 * 1024 * 1024, "metadata-unavailable");
  const body = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  return new Response(body, { headers: response.headers });
};

export function previewBindingReader({ credentials, neonProjectId, request }) {
  if (typeof request !== "function" || !isString(neonProjectId) ||
      !projectIdPattern.test(neonProjectId)) return undefined;
  const { GH_TOKEN, VERCEL_CLIENT_ID, VERCEL_CLIENT_SECRET, VERCEL_INSTALLATION_ID, NEON_API_KEY } = credentials ?? {};
  const vercel = { GH_TOKEN, VERCEL_CLIENT_ID, VERCEL_CLIENT_SECRET, VERCEL_INSTALLATION_ID };
  if (![GH_TOKEN, NEON_API_KEY].every((token) => isString(token) && accessTokenPattern.test(token)) ||
      !Object.values(vercel).every((value) => isString(value) && value.trim() === value)) return undefined;

  const metadata = boundedMetadata(request);
  return async (input) => {
    const desired = canonicalDesired(input);
    if (!desired || !canonicalRef(desired.branch.head_ref)) return undefined;
    const deployment = await discoverPreviewDeployment({ desired, credentials: vercel, request: metadata });
    if (!deployment) return undefined;
    const branch = await discoverPreviewBranch({
      desired, projectId: neonProjectId, accessToken: NEON_API_KEY, request,
    });
    if (!branch) return undefined;
    return {
      vercel_deployment_id: deployment,
      neon_project_id: neonProjectId,
      neon_branch_id: branch,
    };
  };
}
