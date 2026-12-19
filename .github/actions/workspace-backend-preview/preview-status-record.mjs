// The storage boundary and the preview status intent journal use the same
// canonical E2E status intent. Before a protected controller POSTs the
// `Workspace E2E` commit status at a preview's head SHA, it records its
// intent: the PR, environment, branch and head, the deployment and runtime
// generation it proves, the requested and decided flows, the verdict kind,
// and the digests of the run history, publication, outcome evidence and
// pre-POST commit status history it observed. The key names one environment,
// head and pre-POST commit status history digest, and no run, attempt, flow,
// approval or runtime generation: two controllers that observed the same
// status history never both POST, even if an earlier POST reply was lost
// before GitHub's status history showed the accepted row. The journal also
// pins the PR's live branch, deployment and runtime generation. An intent
// concludes nothing: `approval_generation` names the ledger the controller
// read, and only a later operation with fresh authority can act on it.
import { types } from "node:util";
import { environmentIdPattern } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { diffFlowIds } from "../workspace-e2e-flows/flows.mjs";
import { decimalPattern } from "./build-record.mjs";
import { canonicalFields, decodeCanonical, hexDigestPattern, isIsoInstant } from "./immutable-record.mjs";
import { requestableRef } from "./inventory-scope.mjs";
import { canonicalCoverageFlows } from "./preview-flow-coverage.mjs";
import { deploymentPattern, isGitHubIdString, shaPattern } from "./target.mjs";

// An intent is written once and never replaced; only
// `createPreviewStatusRecord` may store one. The field order is the canonical
// byte order. Every field is a string; none names a posted body, a token, a
// customer or a URL.
export const previewStatusSchema = "workspace-preview-status/v1";
const statusFields = Object.freeze([
  "schema",
  "repository_id",
  "pr_number",
  "environment_id",
  "head_ref",
  "head_sha",
  "deployment_id",
  "generation",
  "approval_generation",
  "workflow_id",
  "controller_sha",
  "run_id",
  "run_attempt",
  "e2e_workflow_id",
  "requested_flows",
  "flows",
  "history_digest",
  "publication_digest",
  "kind",
  "evidence_digest",
  "before_digest",
  "observed_at",
]);
export const maxPreviewStatusBytes = 4 * 1024;
const statusPrefix = "preview-e2e-statuses/v1/";

const isHexDigest = (value) => typeof value === "string" && hexDigestPattern.test(value);

/**
 * The object that holds the one E2E status intent of an environment at one
 * head for one pre-POST commit status history, outside every other record and
 * Alchemy stack prefix.
 * @param {string} environmentId
 * @param {string} headSha a full lowercase commit SHA
 * @param {string} beforeDigest the observed pre-POST status history: 64 lowercase hex characters
 */
export const previewStatusKey = (environmentId, headSha, beforeDigest) => {
  if (typeof environmentId !== "string" || !environmentIdPattern.test(environmentId)) {
    throw new TypeError("Invalid environment ID.");
  }
  if (typeof headSha !== "string" || !shaPattern.test(headSha)) throw new TypeError("Invalid head SHA.");
  if (!isHexDigest(beforeDigest)) throw new TypeError("Invalid status history digest.");
  return `${statusPrefix}${environmentId}/${headSha}/${beforeDigest}.json`;
};

/** The environment, head and pre-POST status history digest of exactly a status intent key, else `undefined`. */
export const parsePreviewStatusKey = (key) => {
  if (typeof key !== "string" || !key.startsWith(statusPrefix) || !key.endsWith(".json")) return undefined;
  const parts = key.slice(statusPrefix.length, -".json".length).split("/");
  if (parts.length !== 3) return undefined;
  const [environmentId, headSha, beforeDigest] = parts;
  try {
    if (previewStatusKey(environmentId, headSha, beforeDigest) !== key) return undefined;
  } catch {
    return undefined;
  }
  return { environmentId, headSha, beforeDigest };
};

/**
 * Whether `kind`, `requested` and `flows` form a canonical status verdict:
 * - `passed`: canonical non-`none` selections with `flows === requested`;
 * - `failed`: canonical non-`none` selections with `flows` a subset of `requested`;
 * - `skipped-none`: both literally `"none"`.
 */
const statusFlows = (kind, requested, flows) => {
  if (kind === "skipped-none") return requested === "none" && flows === "none";
  const request = canonicalCoverageFlows(requested);
  const selected = canonicalCoverageFlows(flows);
  if (!request || !selected || request.kind === "none" || selected.kind === "none") return false;
  if (kind === "passed") return flows === requested;
  if (kind === "failed") return diffFlowIds(selected.selected, request.selected).length === 0;
  return false;
};

/**
 * A copy of `entry`, only when it is a plain object of exactly the canonical
 * string fields in canonical order, each read once, bound to `scope`: its
 * repository, PR, environment, head and pre-POST status history and, when the
 * scope names them, its branch, deployment and runtime generation.
 * @param {unknown} entry
 * @param {{ repositoryId: string, prNumber: string, environmentId: string,
 *   headSha: string, beforeDigest: string,
 *   headRef?: string, deploymentId?: string, generation?: string }} scope
 */
export const canonicalPreviewStatus = (entry, scope) => {
  if (types.isProxy(entry)) return undefined;
  const copy = canonicalFields(entry, statusFields);
  if (
    !copy ||
    typeof scope?.repositoryId !== "string" ||
    typeof scope.prNumber !== "string" ||
    typeof scope.environmentId !== "string" ||
    typeof scope.headSha !== "string" ||
    !isHexDigest(scope.beforeDigest)
  ) {
    return undefined;
  }
  const valid =
    copy.schema === previewStatusSchema &&
    copy.repository_id === scope.repositoryId &&
    copy.pr_number === scope.prNumber &&
    copy.environment_id === scope.environmentId &&
    requestableRef(copy.head_ref) &&
    (scope.headRef === undefined || copy.head_ref === scope.headRef) &&
    shaPattern.test(copy.head_sha) && copy.head_sha === scope.headSha &&
    deploymentPattern.test(copy.deployment_id) &&
    (scope.deploymentId === undefined || copy.deployment_id === scope.deploymentId) &&
    isHexDigest(copy.generation) &&
    (scope.generation === undefined || copy.generation === scope.generation) &&
    decimalPattern.test(copy.approval_generation) &&
    isGitHubIdString(copy.workflow_id) &&
    shaPattern.test(copy.controller_sha) && copy.controller_sha !== copy.head_sha &&
    isGitHubIdString(copy.run_id) &&
    copy.run_attempt === "1" &&
    isGitHubIdString(copy.e2e_workflow_id) && copy.e2e_workflow_id !== copy.workflow_id &&
    statusFlows(copy.kind, copy.requested_flows, copy.flows) &&
    isHexDigest(copy.history_digest) &&
    isHexDigest(copy.publication_digest) &&
    isHexDigest(copy.evidence_digest) &&
    copy.before_digest === scope.beforeDigest &&
    isIsoInstant(copy.observed_at);
  return valid ? copy : undefined;
};

export const decodePreviewStatus = (bytes, scope) =>
  decodeCanonical(bytes, maxPreviewStatusBytes, (entry) => canonicalPreviewStatus(entry, scope));
