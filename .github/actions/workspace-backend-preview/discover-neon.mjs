// Discovers the integration-owned Neon branch of one PR's Workspace preview.
//
// The Neon Vercel integration creates `preview/<head ref>` in the trusted
// integration project. `discoverPreviewBranch` finds that branch's ID so an
// approval can bind it, using GET requests for branch metadata only:
//
// 1. `projects/<project>/branches?search=<name>` and its cursor pages. Neon's
//    `search` is a partial match on name or ID, so a concurrent PR's
//    `preview/<head ref>-2` comes back too; only the exact name counts.
// 2. `verifyNeon` on the one exact candidate: the branch itself and its
//    endpoints, which must hold one read-write endpoint.
//
// Every read goes through a guard that allows only those fixed URLs, refuses
// redirects and bounds each body, so nothing can reach `connection_uri`.
// Any doubt (malformed, ambiguous, missing, stale or ineligible evidence)
// returns `undefined`, never a guess and never a provider message.
import {
  accessTokenPattern,
  fail,
  isObject,
  parseJson,
  readBounded,
} from "./inventory-evidence.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";
import {
  branchIdPattern,
  canonicalRef,
  projectIdPattern,
  verifyNeon,
} from "./target.mjs";

const apiBase = "https://console.neon.tech/api/v2/";
const pageSize = 100;
const maxPages = 20;
const maxPageBytes = 1024 * 1024;
const maxRecordBytes = 256 * 1024;
const requestTimeoutMs = 15_000;
const cursorPattern = /^[A-Za-z0-9+/=_.:-]{1,1024}$/;
// `init` and `resetting` branches cannot serve queries yet.
const usableStates = new Set(["ready", "archived"]);

const listUrl = (projectId, name, cursor) => {
  const query = new URLSearchParams({
    search: name,
    sort_by: "name",
    sort_order: "asc",
    limit: String(pageSize),
  });
  if (cursor !== undefined) query.set("cursor", cursor);
  return `${apiBase}projects/${projectId}/branches?${query}`;
};

/**
 * A transport that only performs the given GETs and hands back a buffered,
 * bounded copy of each body. `allow(url)` names the byte limit of an allowed
 * URL, or `undefined` for any other URL.
 */
const guardedTransport = (request, accessToken, allow) => async (input, init = {}) => {
  const url = String(input);
  const limit = allow(url);
  if (
    limit === undefined ||
    (init.method !== undefined && init.method !== "GET") ||
    init.body !== undefined ||
    init.redirect !== "error"
  ) {
    fail("neon-request-refused");
  }
  const response = await request(url, {
    method: "GET",
    headers: { Accept: "application/json", Authorization: `Bearer ${accessToken}` },
    redirect: "error",
    signal: AbortSignal.timeout(requestTimeoutMs),
  });
  if (!(response instanceof Response) || response.status !== 200 || response.redirected === true) {
    await response?.body?.cancel().catch(() => {});
    fail("neon-response-refused");
  }
  const bytes = await readBounded(response, limit, "neon-response-too-large");
  return new Response(new TextDecoder("utf-8", { fatal: true }).decode(bytes), { status: 200, headers: { "content-type": "application/json" } });
};

/** A listed branch, or a failure when Neon's evidence is malformed. */
const readListedBranch = (value, projectId) => {
  if (
    !isObject(value) ||
    typeof value.id !== "string" ||
    !branchIdPattern.test(value.id) ||
    value.project_id !== projectId ||
    typeof value.name !== "string" ||
    typeof value.default !== "boolean" ||
    (value.primary !== undefined && typeof value.primary !== "boolean") ||
    typeof value.current_state !== "string"
  ) {
    fail("neon-branch-malformed");
  }
  return value;
};

/** Every branch whose name is exactly `name`, across all cursor pages. */
const listExactBranches = async (get, projectId, name) => {
  const ids = new Set();
  const cursors = new Set();
  const matches = [];
  let cursor;
  for (let page = 0; page < maxPages; page += 1) {
    const body = parseJson(
      await (await get(listUrl(projectId, name, cursor))).arrayBuffer(),
      "neon-list-malformed",
    );
    if (
      !isObject(body) ||
      !Array.isArray(body.branches) ||
      body.branches.length > pageSize ||
      (body.pagination !== undefined && !isObject(body.pagination))
    ) {
      fail("neon-list-malformed");
    }
    for (const entry of body.branches) {
      const branch = readListedBranch(entry, projectId);
      if (ids.has(branch.id)) fail("neon-list-repeated");
      ids.add(branch.id);
      if (branch.name === name) matches.push(branch);
    }
    const next = body.pagination?.next;
    if (next === undefined) return matches;
    if (
      typeof next !== "string" ||
      !cursorPattern.test(next) ||
      cursors.has(next) ||
      body.branches.length === 0
    ) {
      fail("neon-list-malformed");
    }
    cursors.add(next);
    cursor = next;
  }
  return fail("neon-list-unbounded");
};

/**
 * The exact ID of the PR's integration-owned Neon branch, or `undefined`.
 *
 * `desired` must be exactly what `desiredPreviewEnvironment` derives, and
 * `projectId` the trusted integration project, never a value from PR text or
 * PR code. `request` is the mandatory fetch-compatible transport.
 *
 * @param {{ desired: unknown, projectId: string, accessToken: string, request: typeof fetch }} input
 * @returns {Promise<string | undefined>}
 */
export async function discoverPreviewBranch({ desired, projectId, accessToken, request } = {}) {
  const canonical = canonicalDesired(desired);
  if (
    !canonical ||
    typeof request !== "function" ||
    typeof projectId !== "string" ||
    !projectIdPattern.test(projectId) ||
    typeof accessToken !== "string" ||
    !accessTokenPattern.test(accessToken) ||
    !canonicalRef(canonical.branch.head_ref) ||
    canonical.branch.neon_branch_name !== `preview/${canonical.branch.head_ref}`
  ) {
    return undefined;
  }
  const name = canonical.branch.neon_branch_name;
  const listPrefix = `${apiBase}projects/${projectId}/branches?`;
  try {
    const list = guardedTransport(request, accessToken, (url) =>
      url.startsWith(listPrefix) ? maxPageBytes : undefined,
    );
    const matches = await listExactBranches(
      (url) => list(url, { redirect: "error" }),
      projectId,
      name,
    );
    if (matches.length !== 1) return undefined;
    const [candidate] = matches;
    if (
      candidate.default !== false ||
      candidate.primary === true ||
      !usableStates.has(candidate.current_state)
    ) {
      return undefined;
    }

    const branchUrl = `${apiBase}projects/${projectId}/branches/${candidate.id}`;
    const allowed = new Set([branchUrl, `${branchUrl}/endpoints`]);
    const verified = await verifyNeon(
      {
        NEON_PROJECT_ID: projectId,
        NEON_API_KEY: accessToken,
        APPROVED_NEON_BRANCH_ID: candidate.id,
        GIT_REF: canonical.branch.head_ref,
      },
      guardedTransport(request, accessToken, (url) =>
        allowed.has(url) ? maxRecordBytes : undefined,
      ),
    );
    return verified?.branchId === candidate.id ? candidate.id : undefined;
  } catch {
    return undefined;
  }
}
