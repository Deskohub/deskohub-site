// Lists every preview deployment the Workspace project still holds for one
// approved PR's exact head ref, across heads and states, and confirms each is
// owned by that PR. Read-only: it grants no deletion authority.
//
// Every read is bounded metadata on the fixed Workspace project and team:
// the project before and after, the first `/v7/deployments` page of the exact
// branch twice, and a `/v13` point read of every listed ID plus the approved
// ID. Ownership comes only from each deployment's own Git source: this PR's
// explicit PR ID, or, for the approved ID at the approved head alone, no PR ID.
// A branch match never proves ownership. Any doubt yields `undefined`.
import { isDeepStrictEqual } from "node:util";
import { readDeploymentRecord } from "./closed-vercel.mjs";
import { deploymentStates } from "./deployment-retirement-record.mjs";
import { accessTokenPattern, copyDataFields, fail, isObject } from "./inventory-evidence.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";
import { currentBuildApproval } from "./provider-inventory.mjs";
import { copyRolloutHistory } from "./rollout-history.mjs";
import { boundedMetadata } from "./provider-discovery.mjs";
import {
  canonicalRef,
  deploymentPattern,
  projectId,
  protectedWorkspaceProject,
  readWorkspaceProject,
  repository,
  repositoryId,
  shaPattern,
  teamId,
} from "./target.mjs";
import { pageSize, readBranchDeploymentPage } from "./vercel-branch-deployments.mjs";

const vercelOrigin = "https://api.vercel.com";

// Before this instant a timestamp in milliseconds would be a seconds value.
const earliestMs = 1_000_000_000_000;
const hostnamePattern = /^[a-z0-9-]+\.vercel\.app$/;
const [repositoryOrg, repositoryName] = repository.toLowerCase().split("/");

const isAbsent = (value) => value === undefined || value === null;
const sameText = (value, expected) =>
  (typeof value === "string" || typeof value === "number") && String(value) === String(expected);
const optional = (record, key, matches) => !Object.hasOwn(record, key) || matches(record[key]);
const isTimestamp = (value) =>
  Number.isSafeInteger(value) && value >= earliestMs && value <= 8_640_000_000_000_000;
const isHostname = (value) =>
  typeof value === "string" && hostnamePattern.test(value) && !value.includes("-git-");

/**
 * Exact query of each allowed read. Anything else, including another
 * deployment ID, method, origin or query, is refused before the request.
 */
const allowedQuery = (url, ref, ids) => {
  if (url.pathname === `/v9/projects/${projectId}`) return { teamId };
  if (url.pathname === "/v7/deployments") {
    return { projectId, teamId, branch: ref, limit: String(pageSize) };
  }
  const id = url.pathname.startsWith("/v13/deployments/") && url.pathname.slice(17);
  return ids.has(id) ? { withGitRepoInfo: "true", teamId } : undefined;
};

/**
 * A transport limited to the reads above with the given token. It refuses a
 * reply that is not a direct, unredirected response for the requested URL.
 */
const scopedRequest = (request, ref, accessToken, ids) => async (input, init = {}) => {
  const url = new URL(String(input));
  const query = allowedQuery(url, ref, ids);
  if (
    url.origin !== vercelOrigin || url.username || url.password || url.hash ||
    query === undefined || !isDeepStrictEqual(Object.fromEntries(url.searchParams), query) ||
    [...url.searchParams.keys()].length !== Object.keys(query).length ||
    (init.method ?? "GET") !== "GET" || init.body !== undefined || init.redirect !== "error" ||
    !(init.signal instanceof AbortSignal) ||
    new Headers(init.headers).get("authorization") !== `Bearer ${accessToken}`
  ) {
    fail("vercel-scope");
  }
  const response = await request(input, init);
  if (!(response instanceof Response) || response.redirected ||
      (response.url !== "" && response.url !== url.href)) {
    await response?.body?.cancel?.().catch(() => {});
    fail("vercel-reply-mismatch");
  }
  return response;
};

/** The fields of a listed entry this reader relies on, for drift checks. */
const listedProjection = (entry) => {
  const meta = entry.meta;
  const pick = (record, keys) =>
    Object.fromEntries(keys.filter((key) => Object.hasOwn(record, key)).map((key) => [key, record[key]]));
  return {
    ...pick(entry, ["uid", "id", "projectId", "ownerId", "target", "public", "customEnvironment", "state", "readyState", "type", "gitSource", "url", "created", "createdAt"]),
    meta: pick(meta, [
      "githubCommitRef", "githubCommitSha", "githubRepoId", "githubPrId", "githubCommitOrg", "githubCommitRepo",
    ]),
  };
};

/** The complete single listing page, keyed by ID, or a failure. */
const readListing = async (ref, accessToken, request) => {
  const { deployments, pagination } = await readBranchDeploymentPage({ ref, accessToken, request });
  if (
    !isObject(pagination) ||
    pagination.next !== null ||
    pagination.prev !== null ||
    pagination.count !== deployments.length ||
    deployments.length > pageSize
  ) {
    fail("vercel-list-incomplete");
  }
  return new Map(deployments.map((entry) => [entry.uid, listedProjection(entry)]));
};

/** Whether GitHub identity metadata, where given, agrees with the Git source. */
const metaAgrees = (meta, source, ref, pr) =>
  isObject(meta) &&
  optional(meta, "githubCommitRef", (value) => value === ref) &&
  optional(meta, "githubCommitSha", (value) => value === source.sha) &&
  optional(meta, "githubRepoId", (value) => sameText(value, repositoryId)) &&
  optional(meta, "githubPrId", (value) => sameText(value, pr)) &&
  optional(meta, "githubCommitOrg", (value) => typeof value === "string" && value.toLowerCase() === repositoryOrg) &&
  optional(meta, "githubCommitRepo", (value) => typeof value === "string" && value.toLowerCase() === repositoryName);

// Vercel's top-level source is a best-effort metric. Only the Git
// identity is evidence, and a listing cannot replace the direct read.
const listedSourceAgrees = (listed, source, pr) =>
  isObject(listed) && listed.type === "github" && sameText(listed.repoId, repositoryId) &&
  optional(listed, "ref", value => value === source.ref) &&
  optional(listed, "sha", value => value === source.sha) &&
  (isAbsent(listed.prId) || listed.prId === pr);

/**
 * One owned, terminal, protected GitHub preview of this PR's exact ref, read
 * by ID and cross-checked against its listing entry. Fails on any doubt.
 */
const ownedDeployment = (id, body, listed, scope) => {
  const source = body.gitSource;
  const explicitPr = isObject(source) && Object.hasOwn(source, "prId") && !isAbsent(source.prId);
  const ownedBySource = explicitPr
    ? Number.isSafeInteger(source.prId) && source.prId === scope.prNumber
    // Prior authority attested the approved ID at the approved head only.
    : id === scope.approvedId && source?.sha === scope.approvedSha;
  const gitRepo = body.gitRepo;
  if (
    body.id !== id || !deploymentPattern.test(id) ||
    body.projectId !== projectId || body.ownerId !== teamId ||
    body.target !== null || !isAbsent(body.customEnvironment) || body.public !== false ||
    body.type !== "LAMBDAS" ||
    !deploymentStates.includes(body.readyState) ||
    !optional(body, "state", (value) => value === body.readyState) ||
    !isTimestamp(body.createdAt) ||
    !optional(body, "created", (value) => value === body.createdAt) ||
    !optional(body, "url", isHostname) ||
    !isObject(source) || source.type !== "github" ||
    !sameText(source.repoId, repositoryId) ||
    source.ref !== scope.ref ||
    typeof source.sha !== "string" || !shaPattern.test(source.sha) ||
    !ownedBySource ||
    // The approved ID was attested at the approved head and nowhere else.
    (id === scope.approvedId && source.sha !== scope.approvedSha) ||
    !optional(body, "meta", (meta) => metaAgrees(meta, source, scope.ref, scope.prNumber)) ||
    !optional(body, "gitRepo", () =>
      isObject(gitRepo) &&
      optional(gitRepo, "type", (value) => value === "github") &&
      optional(gitRepo, "repoId", (value) => sameText(value, repositoryId)))
  ) {
    fail("vercel-deployment-unowned");
  }
  // The listing must not contradict the direct read.
  if (
    listed.uid !== id || !optional(listed, "id", value => value === id) ||
    listed.projectId !== projectId ||
    listed.target !== null ||
    !optional(listed, "ownerId", (value) => value === teamId) ||
    !optional(listed, "public", (value) => value === false) ||
    !isAbsent(listed.customEnvironment) ||
    !optional(listed, "state", (value) => value === body.readyState) ||
    !optional(listed, "readyState", (value) => value === body.readyState) ||
    !optional(listed, "type", (value) => value === body.type) ||
    !optional(listed, "gitSource", value => listedSourceAgrees(value, source, scope.prNumber)) ||
    !optional(listed, "url", (value) => isHostname(value) && value === body.url) ||
    !optional(listed, "created", (value) => value === body.createdAt) ||
    !optional(listed, "createdAt", (value) => value === body.createdAt) ||
    !metaAgrees(listed.meta, source, scope.ref, scope.prNumber)
  ) {
    fail("vercel-listing-contradiction");
  }
  return Object.freeze({ id, head: source.sha, createdAt: body.createdAt, state: body.readyState });
};

const byAgeThenId = (a, b) =>
  a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * @param {{ desired: unknown, approval: unknown, accessToken: string, request: typeof fetch }} input
 * @returns {Promise<{
 *   deployments: readonly { id: string, head: string, createdAt: number, state: string }[],
 *   approved: "present" | "absent",
 * } | undefined>}
 */
export const readClosedDeploymentInventory = (options) => inventory(options, null);

export const readUpdatedDeploymentInventory = (options, history) =>
  inventory(options, history ?? undefined);

async function inventory(options, history) {
  try {
    const copy = copyDataFields(options, ["desired", "approval", "accessToken", "request"]);
    if (!copy) return undefined;
    const { desired: input, approval, accessToken, request } = copy;
    const desired = canonicalDesired(input);
    const ref = desired?.branch.head_ref;
    if (
      !desired || typeof request !== "function" ||
      typeof accessToken !== "string" || !accessTokenPattern.test(accessToken) ||
      ref !== desired.branch.vercel_git_branch || !canonicalRef(ref)
    ) {
      return undefined;
    }
    const row = currentBuildApproval([approval], desired);
    if (!row || row.head_sha !== desired.version.head_sha || row.head_ref !== ref) return undefined;
    const scope = {
      ref,
      prNumber: Number(row.pr_number),
      approvedId: row.vercel_deployment_id,
      approvedSha: row.head_sha,
    };

    const prior = history === null ? [] : copyRolloutHistory(history, scope.approvedSha);
    if (!prior || prior.some(head => head.database_branch_id !== row.neon_branch_id)) return;
    const published = new Map(prior.map(head => [head.deployment_id, head.head_sha]));
    if (published.has(scope.approvedId)) return;
    const ids = new Set([scope.approvedId, ...published.keys()]);
    const scoped = scopedRequest(request, ref, accessToken, ids);
    const metadata = boundedMetadata(scoped);
    const projectProtected = async () =>
      protectedWorkspaceProject(await (await readWorkspaceProject(accessToken, metadata)).json());

    if (!await projectProtected()) return undefined;
    const listing = await readListing(ref, accessToken, scoped);
    for (const id of listing.keys()) ids.add(id);

    const deployments = [];
    let approved;
    // A prior approved deployment may already have expired. Confirm its
    // absence directly, even when it never appeared in the sealed plan.
    for (const id of [scope.approvedId, ...[...ids].filter((id) => id !== scope.approvedId).sort()]) {
      const record = await readDeploymentRecord(id, accessToken, scoped);
      const listed = listing.get(id);
      if (record?.state === "absent" && !listed) {
        if (id === scope.approvedId) approved = "absent";
      } else if (record?.state === "present" && listed) {
        const deployment = ownedDeployment(id, record.body, listed, scope);
        if (published.has(id) && (deployment.head !== published.get(id) || deployment.state !== "READY")) return;
        deployments.push(deployment);
        if (id === scope.approvedId) approved = "present";
      } else {
        return undefined;
      }
    }

    // The listing and project must not have moved during the point reads.
    const again = await readListing(ref, accessToken, scoped);
    if (!isDeepStrictEqual(again, listing)) return undefined;
    if (!await projectProtected()) return undefined;

    return Object.freeze({
      deployments: Object.freeze(deployments.sort(byAgeThenId)),
      approved,
    });
  } catch {
    return undefined;
  }
}
