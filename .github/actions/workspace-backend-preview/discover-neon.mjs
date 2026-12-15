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
//
// `observeClosedPreviewBranch` tells cleanup whether an approved branch still
// exists after its PR closed. It needs two independent, agreeing reads: the
// complete project listing (no `search` filter, every cursor page) and a GET of
// the approved branch ID. It never reads endpoints.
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

// `search` is optional: without it the listing covers the whole project.
const listUrl = (projectId, search, cursor) => {
  const query = new URLSearchParams({
    ...(search === undefined ? {} : { search }),
    sort_by: "name",
    sort_order: "asc",
    limit: String(pageSize),
  });
  if (cursor !== undefined) query.set("cursor", cursor);
  return `${apiBase}projects/${projectId}/branches?${query}`;
};
const branchUrl = (projectId, branchId) => `${apiBase}projects/${projectId}/branches/${branchId}`;

/**
 * One metadata GET with the access token, refusing redirects and bounding the
 * body to `limit` bytes. `statuses` are the HTTP statuses the caller accepts;
 * any other status fails. Returns the status and the buffered body.
 */
const guardedGet = async (request, accessToken, url, limit, statuses = [200]) => {
  const response = await request(url, {
    method: "GET",
    headers: { Accept: "application/json", Authorization: `Bearer ${accessToken}` },
    redirect: "error",
    signal: AbortSignal.timeout(requestTimeoutMs),
  });
  if (!(response instanceof Response) || !statuses.includes(response.status) || response.redirected === true) {
    await response?.body?.cancel().catch(() => {});
    fail("neon-response-refused");
  }
  return { status: response.status, bytes: await readBounded(response, limit, "neon-response-too-large") };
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
  const { bytes } = await guardedGet(request, accessToken, url, limit);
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

/**
 * Every listed branch across all cursor pages, filtered by Neon's partial
 * `search` when given. Fails unless the listing is complete and well formed.
 */
const listBranches = async (get, projectId, search) => {
  const ids = new Set();
  const cursors = new Set();
  const branches = [];
  let cursor;
  for (let page = 0; page < maxPages; page += 1) {
    const body = parseJson(await get(listUrl(projectId, search, cursor)), "neon-list-malformed");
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
      branches.push(branch);
    }
    const next = body.pagination?.next;
    if (next === undefined) return branches;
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

/** The canonical desired environment when every input is trusted-shaped. */
const trustedInput = ({ desired, projectId, accessToken, request }) => {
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
  return canonical;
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
  const canonical = trustedInput({ desired, projectId, accessToken, request });
  if (!canonical) return undefined;
  const name = canonical.branch.neon_branch_name;
  try {
    const listed = await listBranches(
      async (url) => (await guardedGet(request, accessToken, url, maxPageBytes)).bytes,
      projectId,
      name,
    );
    const matches = listed.filter((branch) => branch.name === name);
    if (matches.length !== 1) return undefined;
    const [candidate] = matches;
    if (
      candidate.default !== false ||
      candidate.primary === true ||
      !usableStates.has(candidate.current_state)
    ) {
      return undefined;
    }

    const record = branchUrl(projectId, candidate.id);
    const allowed = new Set([record, `${record}/endpoints`]);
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

/**
 * Neon's own answer that a branch does not exist: a JSON error object whose
 * message says "branch not found". Anything else, such as an HTML page from a proxy
 * or an unrelated error, is not proof of absence.
 */
const isNeonNotFound = (bytes) => {
  const body = parseJson(bytes, "neon-not-found-malformed");
  return (
    isObject(body) &&
    typeof body.message === "string" &&
    body.message.toLowerCase() === "branch not found" &&
    (body.code === undefined || body.code === "" || body.code === "BRANCH_NOT_FOUND") &&
    body.branch === undefined
  );
};

/** Whether a listed or fetched branch is the approved non-default branch. */
const isApproved = (branch, projectId, branchId, name) =>
  branch.id === branchId &&
  branch.project_id === projectId &&
  branch.name === name &&
  branch.default === false &&
  branch.primary !== true;

/**
 * Whether the approved Neon branch of a closed PR still exists: `"absent"`,
 * `"present"` or `"unknown"`. It never throws and never returns a provider
 * message.
 *
 * `desired` must be exactly what `desiredPreviewEnvironment` derives,
 * `projectId` the trusted integration project and `branchId` the branch the
 * approval bound, never values from PR text or PR code. `request` is the
 * mandatory fetch-compatible transport; only branch metadata is read.
 *
 * - `"absent"`: the complete project listing holds neither the approved ID
 *   nor the exact name, and the approved ID's GET is Neon's JSON 404.
 * - `"present"`: the listing holds exactly one branch with the exact name, it
 *   is the approved ID, and both the listing and the GET show that ID with the
 *   exact name in the project as a non-default, non-primary branch.
 * - `"unknown"`: anything else, including a renamed branch, a reused name,
 *   disagreement between the two reads, malformed evidence or any failure.
 *
 * @param {{ desired: unknown, projectId: string, branchId: string, accessToken: string, request: typeof fetch }} input
 * @returns {Promise<"absent" | "present" | "unknown">}
 */
export async function observeClosedPreviewBranch({ desired, projectId, branchId, accessToken, request } = {}) {
  const canonical = trustedInput({ desired, projectId, accessToken, request });
  if (!canonical || typeof branchId !== "string" || !branchIdPattern.test(branchId)) return "unknown";
  const name = canonical.branch.neon_branch_name;
  try {
    const listed = await listBranches(
      async (url) => (await guardedGet(request, accessToken, url, maxPageBytes)).bytes,
      projectId,
      undefined,
    );
    const byName = listed.filter((branch) => branch.name === name);
    const byId = listed.filter((branch) => branch.id === branchId);

    const { status, bytes } = await guardedGet(
      request,
      accessToken,
      branchUrl(projectId, branchId),
      maxRecordBytes,
      [200, 404],
    );
    if (status === 404) {
      return byName.length === 0 && byId.length === 0 && isNeonNotFound(bytes) ? "absent" : "unknown";
    }
    const body = parseJson(bytes, "neon-branch-malformed");
    if (!isObject(body)) return "unknown";
    const fetched = readListedBranch(body.branch, projectId);
    return byName.length === 1 &&
      byId.length === 1 &&
      byName[0] === byId[0] &&
      isApproved(byId[0], projectId, branchId, name) &&
      isApproved(fetched, projectId, branchId, name)
      ? "present"
      : "unknown";
  } catch {
    return "unknown";
  }
}
