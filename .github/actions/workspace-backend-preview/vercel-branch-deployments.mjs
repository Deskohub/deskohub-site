// Tells closure whether the Workspace Vercel project still lists any preview
// deployment of one PR's head ref.
//
// One GET of `/v7/deployments` on the fixed Workspace project and team, with
// Vercel's `branch` filter on the exact head ref and no `sha` or `state`
// filter, so every head and every state counts. Any listed deployment of that
// ref blocks closure, even an ERROR or CANCELED one: `present`.
//
// `absent` needs an empty first page that Vercel itself marks as the end of
// the listing. Nothing else implies absence: not a 404, not an error, not a
// page of other branches. Any entry outside the exact project, repository,
// ref or preview target, any malformed or repeated entry, and any refused,
// redirected or oversized response is `unknown`.
import {
  accessTokenPattern,
  fail,
  isObject,
  parseJson,
  readBounded,
} from "./inventory-evidence.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";
import {
  canonicalRef,
  deploymentPattern,
  projectId,
  repositoryId,
  teamId,
} from "./target.mjs";

export const pageSize = 100;
const maxPageBytes = 2 * 1024 * 1024;
const requestTimeoutMs = 15_000;

/** The one listing URL, rebuilt from fixed values and the canonical ref. */
const listUrl = (branch) => {
  const url = new URL("https://api.vercel.com/v7/deployments");
  url.search = new URLSearchParams({
    projectId,
    teamId,
    branch,
    limit: String(pageSize),
  }).toString();
  return url.href;
};

/** One deployment of the exact Workspace preview ref, or a failure. */
const readDeployment = (entry, ref) => {
  if (
    !isObject(entry) ||
    typeof entry.uid !== "string" ||
    !deploymentPattern.test(entry.uid) ||
    entry.projectId !== projectId ||
    // `target` is null for a preview; production and staging never count.
    entry.target !== null ||
    !isObject(entry.meta) ||
    entry.meta.githubCommitRef !== ref ||
    String(entry.meta.githubRepoId) !== String(repositoryId)
  ) {
    fail("vercel-deployment-mismatch");
  }
  return entry.uid;
};

/**
 * The first listing page of the exact ref: each entry checked against the
 * fixed project, repository, ref and preview target, with no repeated ID.
 * Pagination is returned as listed for the caller to judge. Throws on any
 * refused, redirected, oversized, malformed or mismatched response.
 * @param {{ ref: string, accessToken: string, request: typeof fetch }} input
 * @returns {Promise<{ deployments: readonly object[], pagination: object }>}
 */
export async function readBranchDeploymentPage({ ref, accessToken, request }) {
  const response = await request(listUrl(ref), {
    method: "GET",
    headers: { Accept: "application/json", Authorization: `Bearer ${accessToken}` },
    redirect: "error",
    signal: AbortSignal.timeout(requestTimeoutMs),
  });
  if (!(response instanceof Response) || response.status !== 200 || response.redirected === true) {
    await response?.body?.cancel().catch(() => {});
    fail("vercel-list-unavailable");
  }
  const body = parseJson(await readBounded(response, maxPageBytes, "vercel-response-too-large"), "vercel-list-malformed");
  if (
    !isObject(body) ||
    Object.hasOwn(body, "error") ||
    !Array.isArray(body.deployments) ||
    body.deployments.length > pageSize ||
    !isObject(body.pagination)
  ) {
    fail("vercel-list-malformed");
  }
  const ids = new Set();
  for (const entry of body.deployments) {
    const id = readDeployment(entry, ref);
    if (ids.has(id)) fail("vercel-deployment-repeated");
    ids.add(id);
  }
  return { deployments: body.deployments, pagination: body.pagination };
}

/**
 * @param {{ desired: unknown, accessToken: string, request: typeof fetch }} input
 * @returns {Promise<"absent" | "present" | "unknown">}
 */
export async function observeBranchDeployments({ desired, accessToken, request } = {}) {
  const canonical = canonicalDesired(desired);
  const ref = canonical?.branch?.vercel_git_branch;
  if (
    !canonical ||
    typeof request !== "function" ||
    typeof accessToken !== "string" ||
    !accessTokenPattern.test(accessToken) ||
    typeof ref !== "string" ||
    ref !== canonical.branch.head_ref ||
    !canonicalRef(ref)
  ) {
    return "unknown";
  }
  try {
    const { deployments, pagination } = await readBranchDeploymentPage({ ref, accessToken, request });
    if (deployments.length > 0) return "present";
    // An empty page proves absence only as the confirmed end of the listing.
    const { count, next, prev } = pagination;
    return next === null && prev === null && count === 0 ? "absent" : "unknown";
  } catch {
    return "unknown";
  }
}
