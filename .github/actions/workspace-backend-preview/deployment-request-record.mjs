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
import { deploymentRequests } from "./deployment-record-scope.mjs";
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
export const deploymentRequestKey = deploymentRequests.key;
export const parseDeploymentRequestKey = deploymentRequests.parse;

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
