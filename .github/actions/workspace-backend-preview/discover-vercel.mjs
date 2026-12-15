// Finds the Vercel deployment ID of one PR's preview at its exact head.
//
// GitHub's deployment record is only a pointer. The ID is returned only after
// Vercel itself confirms the record's immutable origin is the READY, protected
// Git preview of this repository, PR, ref and SHA. Every doubt, from a stale
// or pending status to an unreadable page, yields no ID; nothing falls back to
// an older record or status.
import { canonicalDesired } from "./inventory-scope.mjs";
import { accessTokenPattern, fail, isString } from "./inventory-evidence.mjs";
import {
  deploymentEnvironment,
  deploymentPattern,
  githubPages,
  verifyVercel,
} from "./target.mjs";

const bot = "vercel[bot]";
const credentialKeys = [
  "GH_TOKEN",
  "VERCEL_CLIENT_ID",
  "VERCEL_CLIENT_SECRET",
  "VERCEL_INSTALLATION_ID",
];

const isId = (value) => Number.isSafeInteger(value) && value > 0;

/** The newest entry by creation time, with the higher ID breaking a tie. */
const newer = (entry, current) => {
  const time = Date.parse(entry.created_at);
  const currentTime = current && Date.parse(current.created_at);
  return !current || time > currentTime || (time === currentTime && entry.id > current.id);
};

/** Fails on any Vercel entry it cannot order, instead of skipping it. */
async function latestByBot(entries, valid) {
  const seen = new Set();
  let latest;
  for await (const entry of entries) {
    if (!isString(entry?.creator?.login)) fail("creator-missing");
    if (entry.creator.login !== bot) continue;
    if (seen.has(entry.id)) fail("repeated-entry");
    seen.add(entry.id);
    if (!isId(entry.id) || typeof entry.created_at !== "string" ||
        !Number.isFinite(Date.parse(entry.created_at)) || !valid(entry)) fail("invalid-entry");
    if (newer(entry, latest)) latest = entry;
  }
  return latest;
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

/**
 * The verified deployment ID and its immutable origin, from one lookup.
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
    const query = new URLSearchParams({ sha, environment: deploymentEnvironment });

    const current = async () => {
      const record = await latestByBot(
        githubPages(`deployments?${query}`, picked.GH_TOKEN, request),
        (entry) => entry.sha === sha && entry.environment === deploymentEnvironment,
      );
      if (!record) return undefined;
      const status = await latestByBot(
        githubPages(`deployments/${record.id}/statuses`, picked.GH_TOKEN, request),
        () => true,
      );
      if (status?.state !== "success") return undefined;
      return { deployment: record.id, status: status.id, origin: immutableOrigin(status.environment_url) };
    };
    const before = await current();
    if (!before) return undefined;
    const { origin } = before;
    const verified = await verifyVercel(
      { number, sha, expectedOrigin: origin },
      { ...picked, GIT_REF: ref },
      request,
    );
    // The pilot verifier accepts any still-successful deployment for the
    // exact origin. A newer deployment may have appeared during its reads.
    const after = await current();
    if (!after || before.deployment !== after.deployment || before.status !== after.status ||
        before.origin !== after.origin) return undefined;
    return verified?.origin === origin && typeof verified.deploymentId === "string" &&
      deploymentPattern.test(verified.deploymentId)
      ? { deploymentId: verified.deploymentId, origin }
      : undefined;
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
