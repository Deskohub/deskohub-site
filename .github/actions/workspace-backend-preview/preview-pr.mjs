// Read-only GitHub proofs about one preview environment's pull request: that
// it is closed, for cleanup, or that it is open, for diagnostics.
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
// exist.
//
// `readOpenPreviewPr` answers the opposite question with the same three reads:
// is that PR open at exactly the desired head, and the only open PR using its
// head branch? It returns `true` only when the PR read, the open list (exactly
// this PR, unpaginated) and the second PR read all agree; any doubt returns
// `undefined`.
// The caller injects `request`; there is no live default. Every read is
// a bodiless GET against one of the two fixed URLs, refuses redirects and
// bounds its body. No token, URL or response value leaves this module.
import { accessTokenPattern, isObject, isUtcTimestamp } from "./inventory-evidence.mjs";
import { readGitHubEvidence } from "./github-evidence.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";
import { canonicalRef, fromRepository, repositoryId, shaPattern } from "./target.mjs";

const ownerLogin = "Deskohub";

/**
 * The PR the canonical desired environment names, with its two read paths, or
 * undefined when the inputs cannot be trusted. Runs before any read.
 */
export const previewPrTarget = ({ desired, githubToken, request }) => {
  if (typeof request !== "function" || typeof githubToken !== "string" || !accessTokenPattern.test(githubToken)) {
    return undefined;
  }
  const canonical = canonicalDesired(desired);
  if (!canonical || canonical.resources.repository_id !== String(repositoryId)) return undefined;
  const number = Number(canonical.resources.pr_number);
  const headRef = canonical.branch.head_ref;
  const headSha = canonical.version.head_sha;
  if (!Number.isSafeInteger(number) || !shaPattern.test(headSha) || !canonicalRef(headRef)) return undefined;
  const openQuery = new URLSearchParams({ state: "open", head: `${ownerLogin}:${headRef}`, per_page: "1" });
  return { desired: canonical, number, headRef, headSha, prUrl: `pulls/${number}`, openUrl: `pulls?${openQuery}` };
};

/** Whether the PR is the target's: same number, internal main base, internal head at its ref and SHA. */
const atTarget = (pr, { number, headRef, headSha }) =>
  isObject(pr) &&
  pr.number === number &&
  isObject(pr.base) &&
  pr.base.ref === "main" &&
  fromRepository(pr.base.repo) &&
  isObject(pr.head) &&
  pr.head.ref === headRef &&
  pr.head.sha === headSha &&
  fromRepository(pr.head.repo);

/** The closure the PR proves for the target, or undefined. */
const closure = (pr, target) => {
  if (
    !atTarget(pr, target) ||
    pr.state !== "closed" ||
    !isUtcTimestamp(pr.closed_at) ||
    typeof pr.merged !== "boolean" ||
    (pr.merged ? !isUtcTimestamp(pr.merged_at) : pr.merged_at !== null)
  ) {
    return undefined;
  }
  return { closed_at: pr.closed_at, merged: pr.merged };
};

/**
 * Whether the PR is open at the target. The list endpoint omits `merged`, so
 * only the single-PR read must report it, as false.
 */
const openAt = (pr, target, { listed }) =>
  atTarget(pr, target) &&
  pr.state === "open" &&
  pr.closed_at === null &&
  pr.merged_at === null &&
  (pr.merged === false || (listed && pr.merged === undefined));

/**
 * @param {{ desired: unknown, githubToken: unknown, request: typeof fetch }} input
 * @returns {Promise<{ closed_at: string, merged: boolean } | undefined>}
 */
export async function readClosedPreviewPr(input = {}) {
  try {
    const target = previewPrTarget(input);
    if (!target) return undefined;
    const { request, githubToken } = input;

    const closed = closure((await readGitHubEvidence(request, githubToken, target.prUrl)).body, target);
    if (!closed) return undefined;

    const open = await readGitHubEvidence(request, githubToken, target.openUrl);
    if (!Array.isArray(open.body) || open.body.length !== 0 || open.paginated) return undefined;

    // Read after the open list: a reopen or new push since shows here.
    const again = closure((await readGitHubEvidence(request, githubToken, target.prUrl)).body, target);
    if (!again || again.closed_at !== closed.closed_at || again.merged !== closed.merged) return undefined;
    return closed;
  } catch {
    return undefined;
  }
}

/**
 * @param {{ desired: unknown, githubToken: unknown, request: typeof fetch }} input
 * @returns {Promise<true | undefined>}
 */
export const readOpenPreviewPr = (input = {}) => readOpen(input, () => true);

// Status publication requires a ready PR even on the last point read.
// Closure and inspection may also observe a draft.
const readyForPreviewStatus = pr =>
  pr.draft === false && isObject(pr.user) && pr.user.type === "User" &&
  typeof pr.user.login === "string" && pr.user.login.trim() !== "" &&
  !pr.user.login.toLowerCase().endsWith("[bot]") && !pr.head.ref.startsWith("dependabot/");

export const isStatusPreviewPr = (pr, target) =>
  openAt(pr, target, { listed: true }) && readyForPreviewStatus(pr);

export const readStatusPreviewPr = (input = {}) => readOpen(input, readyForPreviewStatus);

async function readOpen(input, eligible) {
  try {
    const target = previewPrTarget(input);
    if (!target) return undefined;
    const { request, githubToken } = input;

    const first = await readGitHubEvidence(request, githubToken, target.prUrl);
    if (!openAt(first.body, target, { listed: false }) || !eligible(first.body)) return undefined;

    const open = await readGitHubEvidence(request, githubToken, target.openUrl);
    if (
      !Array.isArray(open.body) ||
      open.body.length !== 1 ||
      open.paginated ||
      !openAt(open.body[0], target, { listed: true }) || !eligible(open.body[0])
    ) {
      return undefined;
    }

    // Read after the open list: a close, merge or new push since shows here.
    const again = await readGitHubEvidence(request, githubToken, target.prUrl);
    if (!openAt(again.body, target, { listed: false }) || !eligible(again.body)) return undefined;
    return true;
  } catch {
    return undefined;
  }
}
