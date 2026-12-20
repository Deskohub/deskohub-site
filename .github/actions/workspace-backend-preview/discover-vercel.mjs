// Finds the Vercel deployment ID of one PR's preview at its exact head, or
// confirms that its head has no deployment at all.
//
// GitHub's deployment record is only a pointer. The ID is returned only after
// Vercel itself confirms the record's immutable origin is the READY, protected
// Git preview of this repository, PR, ref and SHA. Every doubt, from a stale
// or pending status to an unreadable page, yields no ID; nothing falls back to
// an older success for the same branch. Only a verified sibling can be skipped.
import { isDeepStrictEqual } from "node:util";
import { readGitHubEvidence } from "./github-evidence.mjs";
import { canonicalDesired, requestableRef } from "./inventory-scope.mjs";
import { accessTokenPattern, fail, isObject, isString } from "./inventory-evidence.mjs";
import {
  deploymentEnvironment,
  deploymentPattern,
  githubPages,
  isPositiveGitHubId,
  readProtectedPreviewSource,
} from "./target.mjs";

const bot = "vercel[bot]";
const credentialKeys = [
  "GH_TOKEN",
  "VERCEL_CLIENT_ID",
  "VERCEL_CLIENT_SECRET",
  "VERCEL_INSTALLATION_ID",
];

/** Fails on any Vercel entry it cannot order, instead of skipping it. */
async function newestFirst(entries, valid, limit) {
  const seen = new Set();
  const records = [];
  for await (const entry of entries) {
    if (!isString(entry?.creator?.login)) fail("creator-missing");
    if (entry.creator.login !== bot) continue;
    if (seen.has(entry.id)) fail("repeated-entry");
    seen.add(entry.id);
    if (!isPositiveGitHubId(entry.id) || typeof entry.created_at !== "string" ||
        !Number.isFinite(Date.parse(entry.created_at)) || !valid(entry)) fail("invalid-entry");
    records.push(entry);
    records.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id);
    if (records.length > limit) records.pop();
  }
  return records;
}

// One canonical lowercase DNS label under vercel.app: 1-63 letters or digits,
// with hyphens only inside. Branch aliases (`-git-`) are mutable.
const immutableHost = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.vercel\.app$/;

/**
 * The exact immutable `https://<deployment>.vercel.app` origin, or a doubt.
 * Vercel's status URL may carry one trailing slash; the origin never does.
 */
export const immutableOrigin = (environmentUrl) => {
  if (typeof environmentUrl !== "string" || !URL.canParse(environmentUrl)) fail("invalid-origin");
  const url = new URL(environmentUrl);
  const origin = `https://${url.hostname}`;
  if (url.protocol !== "https:" || url.port !== "" || url.username !== "" || url.password !== "" ||
      ![origin, `${origin}/`].includes(environmentUrl) || url.origin !== origin ||
      !immutableHost.test(url.hostname) || url.hostname.includes("-git-")) fail("invalid-origin");
  return origin;
};

// Bound the number of per-deployment provider lookups on a busy commit.
// Exhaustion is inconclusive, never permission to accept an older success.
const maxCandidates = 10;

/** Refuses the whole listing on a record Vercel did not create, or past the budget. */
async function* onlyVercel(entries) {
  let count = 0;
  for await (const entry of entries) {
    if (!isString(entry?.creator?.login)) fail("creator-missing");
    if (entry.creator.login !== bot) fail("foreign-deployment");
    if (++count > maxCandidates) fail("too-many-deployments");
    yield entry;
  }
}

/**
 * The newest Vercel records of the SHA, each with its newest successful status.
 * `exhaustive` covers every record of the SHA or fails, instead of skipping
 * records from other creators and stopping at the budget.
 */
async function* candidates(sha, token, request, exhaustive = false) {
  const query = new URLSearchParams({ sha, environment: deploymentEnvironment });
  const entries = githubPages(`deployments?${query}`, token, request);
  const records = await newestFirst(
    exhaustive ? onlyVercel(entries) : entries,
    (entry) => entry.sha === sha && entry.environment === deploymentEnvironment,
    maxCandidates,
  );
  for (const record of records) {
    const [status] = await newestFirst(
      githubPages(`deployments/${record.id}/statuses`, token, request),
      () => true,
      1,
    );
    if (status?.state !== "success") fail("deployment-unverified");
    yield {
      deployment: record.id, ref: record.ref, status: status.id,
      origin: immutableOrigin(status.environment_url),
    };
  }
}

// Re-read the entire selected prefix, including all skipped siblings.
const unchanged = async (before, entries) => {
  let index = 0;
  for await (const entry of entries) {
    if (!isDeepStrictEqual(entry, before[index++])) return false;
    if (index === before.length) return true;
  }
  return false;
};

/**
 * The protected Vercel preview behind one candidate, after Vercel confirms its
 * origin and a new deployment ID. GitHub commonly uses the commit itself as
 * the deployment ref; an explicit branch must agree with Vercel's Git source.
 */
async function readCandidateSource(entry, sha, credentials, request, seen) {
  const source = await readProtectedPreviewSource({ sha, expectedOrigin: entry.origin }, credentials, request);
  if (source.origin !== entry.origin || typeof source.deploymentId !== "string" ||
      !deploymentPattern.test(source.deploymentId) || seen.has(source.deploymentId)) fail("deployment-mismatch");
  seen.add(source.deploymentId);
  if (entry.ref !== undefined && entry.ref !== sha && entry.ref !== source.ref &&
      entry.ref !== `refs/heads/${source.ref}`) fail("ref-mismatch");
  return source;
}

/** Another PR's preview on another branch, never an ambiguous record or this PR. */
const isSibling = (entry, source, { ref, number }) =>
  source.ref !== ref && entry.ref !== undefined &&
  isPositiveGitHubId(source.prId) && source.prId !== number;

/**
 * The canonical target and the credentials, taken before any read so callers
 * cannot swap them, or nothing.
 */
function previewTarget(desired, credentials, request) {
  const canonical = canonicalDesired(desired);
  const picked = Object.fromEntries(
    credentialKeys.map((key) => [key, credentials?.[key]]),
  );
  if (!canonical || typeof request !== "function" ||
      !credentialKeys.every((key) => typeof picked[key] === "string") ||
      !accessTokenPattern.test(picked.GH_TOKEN)) return undefined;
  return {
    number: Number(canonical.resources.pr_number),
    sha: canonical.version.head_sha,
    ref: canonical.branch.vercel_git_branch,
    picked,
  };
}

/**
 * The verified deployment ID and its immutable origin, for the newest matching Git preview.
 *
 * @param {{
 *   desired: unknown,
 *   credentials: Record<string, string | undefined>,
 *   request: typeof fetch,
 * }} options
 * @returns {Promise<{ deploymentId: string, origin: string } | undefined>}
 */
export async function discoverPreviewDeploymentBinding({ desired, credentials, request } = {}) {
  try {
    const target = previewTarget(desired, credentials, request);
    if (!target) return undefined;
    const { number, sha, ref, picked } = target;
    const current = () => candidates(sha, picked.GH_TOKEN, request);
    const before = [];
    const seen = new Set();
    for await (const entry of current()) {
      before.push(entry);
      const source = await readCandidateSource(entry, sha, picked, request, seen);
      const { deploymentId, origin, prId } = source;
      if (source.ref === ref) {
        if (prId !== undefined && prId !== number) return undefined;
        return await unchanged(before, current()) ? { deploymentId, origin } : undefined;
      }
      if (!isSibling(entry, source, target)) return undefined;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * @param {{
 *   desired: unknown,
 *   credentials: Record<string, string | undefined>,
 *   request: typeof fetch,
 * }} options
 * @returns {Promise<string | undefined>} The exact deployment ID, or nothing.
 */
export async function discoverPreviewDeployment(options) {
  return (await discoverPreviewDeploymentBinding(options))?.deploymentId;
}

/**
 * Whether GitHub records no deployment of this PR's exact head, between two
 * reads of its branch at that head. Every deployment record of the SHA in the
 * Workspace environment counts, whatever its state or creator, unless Vercel
 * verifies it as another PR's protected preview on another branch. Both
 * complete listings must agree. Any doubt is `false`; it never throws or logs.
 *
 * @param {{
 *   desired: unknown,
 *   credentials: Record<string, string | undefined>,
 *   request: typeof fetch,
 * }} options
 * @returns {Promise<boolean>}
 */
export async function verifyNoDeploymentForHead({ desired, credentials, request } = {}) {
  try {
    const target = previewTarget(desired, credentials, request);
    if (!target || !requestableRef(target.ref)) return false;
    const { sha, ref, picked } = target;
    const branchPath = `git/ref/heads/${ref.split("/").map(encodeURIComponent).join("/")}`;
    const branchAtHead = async () => {
      const { body, paginated } = await readGitHubEvidence(request, picked.GH_TOKEN, branchPath);
      return !paginated && isObject(body) && body.ref === `refs/heads/${ref}` &&
        isObject(body.object) && body.object.type === "commit" && body.object.sha === sha;
    };
    const sample = async () => {
      const entries = [];
      for await (const entry of candidates(sha, picked.GH_TOKEN, request, true)) entries.push(entry);
      return entries;
    };

    if (!await branchAtHead()) return false;
    const before = await sample();
    const seen = new Set();
    for (const entry of before) {
      if (entry.ref === ref || entry.ref === `refs/heads/${ref}`) return false;
      const source = await readCandidateSource(entry, sha, picked, request, seen);
      if (!isSibling(entry, source, target)) return false;
    }
    return isDeepStrictEqual(before, await sample()) && await branchAtHead();
  } catch {
    return false;
  }
}
