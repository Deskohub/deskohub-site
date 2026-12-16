// Finds the Vercel deployment ID of one PR's preview at its exact head.
//
// GitHub's deployment record is only a pointer. The ID is returned only after
// Vercel itself confirms the record's immutable origin is the READY, protected
// Git preview of this repository, PR, ref and SHA. Every doubt, from a stale
// or pending status to an unreadable page, yields no ID; nothing falls back to
// an older success for the same branch. Only a verified sibling can be skipped.
import { isDeepStrictEqual } from "node:util";
import { canonicalDesired } from "./inventory-scope.mjs";
import { accessTokenPattern, fail, isString } from "./inventory-evidence.mjs";
import {
  deploymentEnvironment,
  deploymentPattern,
  githubPages,
  readProtectedPreviewSource,
} from "./target.mjs";

const bot = "vercel[bot]";
const credentialKeys = [
  "GH_TOKEN",
  "VERCEL_CLIENT_ID",
  "VERCEL_CLIENT_SECRET",
  "VERCEL_INSTALLATION_ID",
];

const isId = (value) => Number.isSafeInteger(value) && value > 0;

/** Fails on any Vercel entry it cannot order, instead of skipping it. */
async function newestFirst(entries, valid, limit) {
  const seen = new Set();
  const records = [];
  for await (const entry of entries) {
    if (!isString(entry?.creator?.login)) fail("creator-missing");
    if (entry.creator.login !== bot) continue;
    if (seen.has(entry.id)) fail("repeated-entry");
    seen.add(entry.id);
    if (!isId(entry.id) || typeof entry.created_at !== "string" ||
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
const immutableOrigin = (environmentUrl) => {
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

async function* candidates(sha, token, request) {
  const query = new URLSearchParams({ sha, environment: deploymentEnvironment });
  const records = await newestFirst(
    githubPages(`deployments?${query}`, token, request),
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
    const canonical = canonicalDesired(desired);
    // Snapshot the credentials before any read, so callers cannot swap them.
    const picked = Object.fromEntries(
      credentialKeys.map((key) => [key, credentials?.[key]]),
    );
    if (!canonical || typeof request !== "function" ||
        !credentialKeys.every((key) => typeof picked[key] === "string") ||
        !accessTokenPattern.test(picked.GH_TOKEN)) return undefined;

    const number = Number(canonical.resources.pr_number);
    const sha = canonical.version.head_sha;
    const ref = canonical.branch.vercel_git_branch;
    const current = () => candidates(sha, picked.GH_TOKEN, request);
    const before = [];
    const seen = new Set();
    for await (const entry of current()) {
      before.push(entry);
      const source = await readProtectedPreviewSource({ sha, expectedOrigin: entry.origin }, picked, request);
      const { deploymentId, origin, prId } = source;
      if (origin !== entry.origin || typeof deploymentId !== "string" ||
          !deploymentPattern.test(deploymentId) || seen.has(deploymentId)) return undefined;
      seen.add(deploymentId);

      // GitHub commonly uses the commit itself as the deployment ref.
      // An explicit branch must agree with Vercel's immutable Git source.
      if (entry.ref !== undefined && entry.ref !== sha && entry.ref !== source.ref &&
          entry.ref !== `refs/heads/${source.ref}`) return undefined;
      if (source.ref === ref) {
        if (prId !== undefined && prId !== number) return undefined;
        return await unchanged(before, current()) ? { deploymentId, origin } : undefined;
      }
      // Never skip an ambiguous record or a different ref of this PR.
      if (entry.ref === undefined || !isId(prId) || prId === number) return undefined;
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
