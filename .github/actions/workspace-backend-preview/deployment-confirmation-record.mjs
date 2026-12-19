// The storage boundary and the deployment confirmation journal use the same
// canonical deployment confirmation. After a protected controller has acted on
// a deployment request and observed the deployment it created for the
// requested head, it records that observation: the PR, environment, head and
// branch of the request, the storage generation and digest of the request it
// acted on, the deployment ID and the times the deployment was created and
// observed. The key identifies one environment at one requested head, beside
// its request; the journal also pins the PR's live branch. A confirmation
// concludes nothing: the caller checks that the request the digest names is
// the one it acts on and that the deployment still exists.
import { types } from "node:util";
import { deploymentConfirmations } from "./deployment-record-scope.mjs";
import { decimalPattern } from "./build-record.mjs";
import { canonicalFields, decodeCanonical, hexDigestPattern, isIsoInstant } from "./immutable-record.mjs";
import { requestableRef } from "./inventory-scope.mjs";
import { deploymentPattern, shaPattern } from "./target.mjs";

// A confirmation is written once and never replaced; only
// `createDeploymentConfirmationRecord` may store one. The field order is the
// canonical byte order. Every field is a string; none names a customer, a
// secret or a URL.
export const deploymentConfirmationSchema = "workspace-preview-deployment-confirmation/v1";
const confirmationFields = Object.freeze([
  "schema",
  "repository_id",
  "pr_number",
  "environment_id",
  "head_sha",
  "head_ref",
  "intent_generation",
  "intent_digest",
  "deployment_id",
  "deployment_created_at",
  "observed_at",
]);
export const maxDeploymentConfirmationBytes = 4 * 1024;
export const deploymentConfirmationKey = deploymentConfirmations.key;
export const parseDeploymentConfirmationKey = deploymentConfirmations.parse;

/**
 * A copy of `entry`, only when it is a plain object of exactly the canonical
 * string fields in canonical order, each read once, bound to `scope`: its
 * repository, PR, environment, requested head and, when the scope names one,
 * its branch. The deployment was created no later than it was observed; the
 * journal also checks that the bucket created the record no earlier.
 * @param {unknown} entry
 * @param {{ repositoryId: string, prNumber: string, environmentId: string,
 *   headSha: string, headRef?: string }} scope
 */
export const canonicalDeploymentConfirmation = (entry, scope) => {
  if (types.isProxy(entry)) return undefined;
  const copy = canonicalFields(entry, confirmationFields);
  if (!copy || typeof scope?.headSha !== "string") return undefined;
  const valid =
    copy.schema === deploymentConfirmationSchema &&
    copy.repository_id === scope.repositoryId &&
    copy.pr_number === scope.prNumber &&
    copy.environment_id === scope.environmentId &&
    shaPattern.test(copy.head_sha) && copy.head_sha === scope.headSha &&
    requestableRef(copy.head_ref) &&
    (scope.headRef === undefined || copy.head_ref === scope.headRef) &&
    decimalPattern.test(copy.intent_generation) &&
    hexDigestPattern.test(copy.intent_digest) &&
    deploymentPattern.test(copy.deployment_id) &&
    isIsoInstant(copy.deployment_created_at) &&
    isIsoInstant(copy.observed_at) &&
    Date.parse(copy.deployment_created_at) <= Date.parse(copy.observed_at);
  return valid ? copy : undefined;
};

export const decodeDeploymentConfirmation = (bytes, scope) =>
  decodeCanonical(bytes, maxDeploymentConfirmationBytes, (entry) => canonicalDeploymentConfirmation(entry, scope));
