// Read-only proof of who owns the commit status at one preview environment's
// head SHA. GitHub commit statuses belong to the commit, not to a PR, so a
// status published for this PR is also seen by every other open PR whose head
// is the same SHA.
//
// `readPreviewStatusOwner` answers for the canonical `desired` environment:
// - 'unique': its PR is the only open PR at its head SHA;
// - 'shared': its PR is open at the SHA, and another open PR, draft or not,
//   has the same head SHA;
// - undefined: any doubt. It never throws and never logs.
//
// It reads, in order, and stops at the first doubt:
// 1. `readStatusPreviewPr`: the PR, the open PRs on its head branch (exactly
//    this one) and the PR again;
// 2. the PRs GitHub associates with the commit, twice, from one unpaginated
//    page of fewer than 100, which must list this PR as an open, internal,
//    ready, human-authored PR on main at the exact ref and SHA and must agree
//    on every PR's state and head SHA;
// 3. `readStatusPreviewPr` again, so a close, push or new branch PR shows.
//
// A closed PR, or an open PR whose head has moved past this SHA, does not own
// the SHA's statuses. The caller injects `request`; there is no live default.
// No token, URL or response value leaves this module.
import { isDeepStrictEqual } from "node:util";
import { isObject, isUtcTimestamp } from "./inventory-evidence.mjs";
import { readGitHubEvidence } from "./github-evidence.mjs";
import { isStatusPreviewPr, previewPrTarget, readStatusPreviewPr } from "./preview-pr.mjs";
import { isPositiveGitHubId, shaPattern } from "./target.mjs";

const pageSize = 100;

/** One commit-listed PR reduced to what decides ownership, or undefined when malformed or contradictory. */
const listedPr = (pr) => {
  if (!isObject(pr) || !isPositiveGitHubId(pr.number)) return undefined;
  if (!isObject(pr.head) || typeof pr.head.sha !== "string" || !shaPattern.test(pr.head.sha)) return undefined;
  if (pr.state === "open") {
    if (pr.closed_at !== null || pr.merged_at !== null ||
        (pr.merged !== undefined && pr.merged !== false) || typeof pr.draft !== "boolean") return undefined;
  } else if (pr.state !== "closed" || !isUtcTimestamp(pr.closed_at)) {
    return undefined;
  }
  return { number: pr.number, state: pr.state, sha: pr.head.sha, draft: pr.draft };
};

/**
 * The ownership one commit-PR list proves, with the summary the second list
 * must repeat, or undefined.
 */
const commitOwnership = ({ body, paginated }, target) => {
  if (paginated || !Array.isArray(body) || body.length >= pageSize) return undefined;
  const summary = [];
  const seen = new Set();
  let own = false;
  let shared = false;
  for (const pr of body) {
    const entry = listedPr(pr);
    if (!entry || seen.has(entry.number)) return undefined;
    seen.add(entry.number);
    summary.push(entry);
    if (entry.number === target.number) {
      if (!isStatusPreviewPr(pr, target)) return undefined;
      own = true;
    } else if (entry.state === "open" && entry.sha === target.headSha) {
      shared = true;
    }
  }
  if (!own) return undefined;
  summary.sort((a, b) => a.number - b.number);
  return { owner: shared ? "shared" : "unique", summary };
};

/**
 * @param {{ desired: unknown, githubToken: unknown, request: typeof fetch }} input
 * @returns {Promise<"unique" | "shared" | undefined>}
 */
export async function readPreviewStatusOwner(input = {}) {
  try {
    const { desired, githubToken, request } = input;
    const target = previewPrTarget({ desired, githubToken, request });
    if (!target || target.headRef.startsWith("dependabot/")) return;
    const openInput = { desired: target.desired, githubToken, request };
    const commitPullsUrl = `commits/${target.headSha}/pulls?per_page=${pageSize}`;

    if ((await readStatusPreviewPr(openInput)) !== true) return undefined;

    const first = commitOwnership(await readGitHubEvidence(request, githubToken, commitPullsUrl), target);
    if (!first) return undefined;
    const second = commitOwnership(await readGitHubEvidence(request, githubToken, commitPullsUrl), target);
    if (!second || !isDeepStrictEqual(first, second)) return undefined;

    // Read after the commit lists: a close, push or new branch PR since shows here.
    if ((await readStatusPreviewPr(openInput)) !== true) return undefined;
    return first.owner;
  } catch {
    return undefined;
  }
}
