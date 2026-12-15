// Read-only GitHub proof that one preview environment's pull request is
// closed, for cleanup.
//
// `readClosedPreviewPr` answers one question: is the PR the canonical
// `desired` environment names closed at exactly the head it names, with no
// open PR now using the same head branch? When every check passes it returns
// `{ closed_at, merged }` as GitHub reports them. Any doubt returns
// `undefined`; it never throws.
//
// It reads, in order, and stops at the first doubt:
// 1. the PR by number, which must be closed, internal to this repository on
//    both head and base, based on main, at the desired head ref and SHA, with
//    a valid `closed_at` and `merged` consistent with `merged_at`;
// 2. the open PRs whose head is the same branch, which must be an empty,
//    unpaginated list: another open PR still owns the branch's bindings;
// 3. the PR again, which must report the same closure, so a reopen or a
//    head change during the check shows.
//
// A merged and an unmerged close both qualify, and the head branch may still
// exist. The caller injects `request`; there is no live default. Every read is
// a bodiless GET against one of the two fixed URLs, refuses redirects and
// bounds its body. No token, URL or response value leaves this module.
import { accessTokenPattern, fail, isObject, parseJson, readBounded } from "./inventory-evidence.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";
import { canonicalRef, ownerId, repositoryId, shaPattern } from "./target.mjs";

const repositoryApi = "https://api.github.com/repos/Deskohub/deskohub-site";
const ownerLogin = "Deskohub";
const maxBodyBytes = 1024 * 1024;
const requestTimeoutMs = 15_000;
const timestampPattern = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;

const validTimestamp = (value) =>
  typeof value === "string" && timestampPattern.test(value) && Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value.replace("Z", ".000Z");

const internal = (repo) =>
  isObject(repo) && repo.id === repositoryId && isObject(repo.owner) && repo.owner.id === ownerId;

/** One guarded GET: the body as JSON and whether GitHub supplies pagination links. */
const read = async (request, githubToken, url) => {
  let response;
  try {
    response = await request(url, {
      method: "GET",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${githubToken}`,
        "User-Agent": "Deskohub-Workspace-Preview-Cleanup",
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
  const paginated = response.headers.has("link");
  const body = parseJson(await readBounded(response, maxBodyBytes, "body"), "body");
  return { body, paginated };
};

/** The closure the PR proves for the desired environment, or undefined. */
const closure = (pr, number, headRef, headSha) => {
  if (
    !isObject(pr) ||
    pr.number !== number ||
    pr.state !== "closed" ||
    !validTimestamp(pr.closed_at) ||
    typeof pr.merged !== "boolean" ||
    (pr.merged ? !validTimestamp(pr.merged_at) : pr.merged_at !== null) ||
    !isObject(pr.base) ||
    pr.base.ref !== "main" ||
    !internal(pr.base.repo) ||
    !isObject(pr.head) ||
    pr.head.ref !== headRef ||
    pr.head.sha !== headSha ||
    !internal(pr.head.repo)
  ) {
    return undefined;
  }
  return { closed_at: pr.closed_at, merged: pr.merged };
};

/**
 * @param {{ desired: unknown, githubToken: unknown, request: typeof fetch }} input
 * @returns {Promise<{ closed_at: string, merged: boolean } | undefined>}
 */
export async function readClosedPreviewPr({ desired, githubToken, request } = {}) {
  try {
    if (typeof request !== "function" || typeof githubToken !== "string" || !accessTokenPattern.test(githubToken)) {
      return undefined;
    }
    const canonical = canonicalDesired(desired);
    if (!canonical || canonical.resources.repository_id !== String(repositoryId)) return undefined;
    const number = Number(canonical.resources.pr_number);
    const headRef = canonical.branch.head_ref;
    const headSha = canonical.version.head_sha;
    if (!Number.isSafeInteger(number) || !shaPattern.test(headSha) || !canonicalRef(headRef)) return undefined;

    const prUrl = `${repositoryApi}/pulls/${number}`;
    const openQuery = new URLSearchParams({ state: "open", head: `${ownerLogin}:${headRef}`, per_page: "1" });
    const openUrl = `${repositoryApi}/pulls?${openQuery}`;

    const first = await read(request, githubToken, prUrl);
    const closed = closure(first.body, number, headRef, headSha);
    if (!closed) return undefined;

    const open = await read(request, githubToken, openUrl);
    if (!Array.isArray(open.body) || open.body.length !== 0 || open.paginated) return undefined;

    // Read after the open list: a reopen or new push since shows here.
    const again = closure((await read(request, githubToken, prUrl)).body, number, headRef, headSha);
    if (!again || again.closed_at !== closed.closed_at || again.merged !== closed.merged) return undefined;
    return closed;
  } catch {
    return undefined;
  }
}
