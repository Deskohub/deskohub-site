// The storage boundary and the deployment request journal use the same
// canonical deployment request. Before a protected controller acts on a
// request to deploy a PR's preview at one exact head, it records its intent:
// the PR, environment, head and branch it requests, the approval ledger
// generation it read and the digest of the inventory it observed. The key
// identifies one environment at one requested head; the journal also pins the
// PR's live branch. A request concludes nothing: `approval_generation` names
// the ledger the controller read, not an approval of this deployment, and only
// a later operation with fresh authority and a fresh read of every provider
// can act on it.
import { environmentIdPattern } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { decimalPattern } from "./build-record.mjs";
import { canonicalFields, decodeCanonical, hexDigestPattern, isIsoInstant } from "./immutable-record.mjs";
import { requestableRef } from "./inventory-scope.mjs";
import { shaPattern } from "./target.mjs";

// A request is written once and never replaced; only
// `createDeploymentRequestRecord` may store one. The field order is the
// canonical byte order. Every field is a string; none names a customer, a
// secret or a URL.
export const deploymentRequestSchema = "workspace-preview-deployment-request/v1";
const requestFields = Object.freeze([
  "schema",
  "repository_id",
  "pr_number",
  "environment_id",
  "head_sha",
  "head_ref",
  "approval_generation",
  "inventory_digest",
  "workflow_id",
  "run_id",
  "run_attempt",
  "controller_sha",
  "observed_at",
]);
export const maxDeploymentRequestBytes = 4 * 1024;
const requestPrefix = "preview-deployment-requests/v1/";

export function deploymentRequestPrefix(environmentId) {
  if (typeof environmentId !== "string" || !environmentIdPattern.test(environmentId)) {
    throw new TypeError("Invalid environment ID.");
  }
  return requestPrefix + environmentId + "/";
}

/**
 * The object that holds one environment's request for one exact head,
 * outside every other record and Alchemy stack prefix.
 * @param {string} environmentId
 * @param {string} headSha the requested head: a full lowercase commit SHA
 */
export const deploymentRequestKey = (environmentId, headSha) => {
  if (typeof headSha !== "string" || !shaPattern.test(headSha)) throw new TypeError("Invalid head SHA.");
  return deploymentRequestPrefix(environmentId) + headSha + ".json";
};

/** The environment ID and requested head of exactly a deployment request key, else `undefined`. */
export const parseDeploymentRequestKey = (key) => {
  if (typeof key !== "string" || !key.startsWith(requestPrefix) || !key.endsWith(".json")) return undefined;
  const [environmentId, headSha, ...rest] = key.slice(requestPrefix.length, -".json".length).split("/");
  if (rest.length !== 0 || !environmentIdPattern.test(environmentId) || !shaPattern.test(headSha ?? "")) return undefined;
  return deploymentRequestKey(environmentId, headSha) === key ? { environmentId, headSha } : undefined;
};

/**
 * A copy of `entry`, only when it is a plain object of exactly the canonical
 * string fields in canonical order, each read once, bound to `scope`: its
 * repository, PR, environment, requested head and, when the scope names one,
 * its branch.
 * @param {unknown} entry
 * @param {{ repositoryId: string, prNumber: string, environmentId: string,
 *   headSha: string, headRef?: string }} scope
 */
export const canonicalDeploymentRequest = (entry, scope) => {
  const copy = canonicalFields(entry, requestFields);
  if (!copy || typeof scope?.headSha !== "string") return undefined;
  const valid =
    copy.schema === deploymentRequestSchema &&
    copy.repository_id === scope.repositoryId &&
    copy.pr_number === scope.prNumber &&
    copy.environment_id === scope.environmentId &&
    shaPattern.test(copy.head_sha) && copy.head_sha === scope.headSha &&
    requestableRef(copy.head_ref) &&
    (scope.headRef === undefined || copy.head_ref === scope.headRef) &&
    decimalPattern.test(copy.approval_generation) &&
    hexDigestPattern.test(copy.inventory_digest) &&
    decimalPattern.test(copy.workflow_id) &&
    decimalPattern.test(copy.run_id) &&
    copy.run_attempt === "1" &&
    shaPattern.test(copy.controller_sha) &&
    isIsoInstant(copy.observed_at);
  return valid ? copy : undefined;
};

export const decodeDeploymentRequest = (bytes, scope) =>
  decodeCanonical(bytes, maxDeploymentRequestBytes, (entry) => canonicalDeploymentRequest(entry, scope));
