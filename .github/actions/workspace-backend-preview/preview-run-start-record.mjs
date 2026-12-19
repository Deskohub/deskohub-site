// The storage boundary and the preview run start journal use the same
// canonical E2E run start. After a protected controller has dispatched the
// Workspace E2E workflow against one live preview and GitHub has named the
// run it started, the controller records that start: the PR, environment,
// head, deployment and runtime generation of the coverage target, the E2E run
// ID GitHub returned, the run history the dispatch observed, and the storage
// generation and digest of the original dispatch intent. The key names one
// runtime generation at one head and one E2E run, and no branch or workflow
// selector. A start concludes nothing: the caller checks that the intent the
// digest names is the one it acts on.
import { types } from "node:util";
import { environmentIdPattern } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { decimalPattern } from "./build-record.mjs";
import { canonicalFields, decodeCanonical, hexDigestPattern, isIsoInstant } from "./immutable-record.mjs";
import { deploymentPattern, isGitHubIdString, shaPattern } from "./target.mjs";

// A start is written once and never replaced; only
// `createPreviewRunStartRecord` may store one. The field order is the
// canonical byte order. Every field is a string; none names a customer, a
// secret or a URL.
export const previewRunStartSchema = "workspace-preview-run-start/v1";
const runStartFields = Object.freeze([
  "schema",
  "repository_id",
  "pr_number",
  "environment_id",
  "head_sha",
  "deployment_id",
  "generation",
  "e2e_run_id",
  "history_digest",
  "intent_generation",
  "intent_digest",
  "observed_at",
]);
export const maxPreviewRunStartBytes = 4 * 1024;
const runStartPrefix = "preview-e2e-starts/v1/";

const isHexDigest = (value) => typeof value === "string" && hexDigestPattern.test(value);

/**
 * The object that holds the one start record of an E2E run against an
 * environment's runtime generation at one head, outside every other record
 * and Alchemy stack prefix.
 * @param {string} environmentId
 * @param {string} headSha the full lowercase incoming commit SHA
 * @param {string} generation the runtime generation: 64 lowercase hex characters
 * @param {string} runId the GitHub E2E run ID
 */
export const previewRunStartKey = (environmentId, headSha, generation, runId) => {
  if (typeof environmentId !== "string" || !environmentIdPattern.test(environmentId)) {
    throw new TypeError("Invalid environment ID.");
  }
  if (typeof headSha !== "string" || !shaPattern.test(headSha)) throw new TypeError("Invalid head SHA.");
  if (!isHexDigest(generation)) throw new TypeError("Invalid runtime generation.");
  if (!isGitHubIdString(runId)) throw new TypeError("Invalid run ID.");
  return `${runStartPrefix}${environmentId}/${headSha}/${generation}/${runId}.json`;
};

/** The environment, head, runtime generation and run ID of exactly a run start key, else `undefined`. */
export const parsePreviewRunStartKey = (key) => {
  if (typeof key !== "string" || !key.startsWith(runStartPrefix) || !key.endsWith(".json")) return undefined;
  const parts = key.slice(runStartPrefix.length, -".json".length).split("/");
  if (parts.length !== 4) return undefined;
  const [environmentId, headSha, generation, runId] = parts;
  try {
    if (previewRunStartKey(environmentId, headSha, generation, runId) !== key) return undefined;
  } catch {
    return undefined;
  }
  return { environmentId, headSha, generation, runId };
};

/**
 * A copy of `entry`, only when it is a plain object of exactly the canonical
 * string fields in canonical order, each read once, bound to `scope`: its
 * repository, PR, environment, head, runtime generation and run and, when the
 * scope names it, its deployment.
 * @param {unknown} entry
 * @param {{ repositoryId: string, prNumber: string, environmentId: string,
 *   headSha: string, generation: string, runId: string, deploymentId?: string }} scope
 */
export const canonicalPreviewRunStart = (entry, scope) => {
  if (types.isProxy(entry)) return undefined;
  const copy = canonicalFields(entry, runStartFields);
  if (!copy || typeof scope?.headSha !== "string" || !isHexDigest(scope.generation) ||
      !isGitHubIdString(scope.runId)) return undefined;
  const valid =
    copy.schema === previewRunStartSchema &&
    copy.repository_id === scope.repositoryId &&
    copy.pr_number === scope.prNumber &&
    copy.environment_id === scope.environmentId &&
    shaPattern.test(copy.head_sha) && copy.head_sha === scope.headSha &&
    deploymentPattern.test(copy.deployment_id) &&
    (scope.deploymentId === undefined || copy.deployment_id === scope.deploymentId) &&
    copy.generation === scope.generation &&
    isGitHubIdString(copy.e2e_run_id) && copy.e2e_run_id === scope.runId &&
    isHexDigest(copy.history_digest) &&
    decimalPattern.test(copy.intent_generation) &&
    isHexDigest(copy.intent_digest) &&
    isIsoInstant(copy.observed_at);
  return valid ? copy : undefined;
};

export const decodePreviewRunStart = (bytes, scope) =>
  decodeCanonical(bytes, maxPreviewRunStartBytes, (entry) => canonicalPreviewRunStart(entry, scope));
