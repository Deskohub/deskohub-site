// The storage boundary and the preview dispatch journal use the same
// canonical E2E dispatch intent. Before a protected controller dispatches the
// Workspace E2E workflow against one live preview, it records its intent: the
// PR, environment, branch and head, the deployment and runtime generation it
// targets, the flows the PR requested and the subset it dispatches, the
// digest of the run history it observed and the digest of the publication it
// read. The key names one runtime generation at one head and one observed
// history, and no workflow or flow selection: two controllers that observed
// the same history never both launch, whichever flows each selected. The
// journal also pins the PR's live branch and deployment. An intent concludes
// nothing: `approval_generation` names the ledger the controller read, and
// only a later operation with fresh authority can act on it.
import { types } from "node:util";
import { environmentIdPattern } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { diffFlowIds } from "../workspace-e2e-flows/flows.mjs";
import { decimalPattern } from "./build-record.mjs";
import { canonicalFields, decodeCanonical, hexDigestPattern, isIsoInstant } from "./immutable-record.mjs";
import { requestableRef } from "./inventory-scope.mjs";
import { canonicalCoverageFlows } from "./preview-flow-coverage.mjs";
import { deploymentPattern, isGitHubIdString, shaPattern } from "./target.mjs";

// An intent is written once and never replaced; only
// `createPreviewDispatchRecord` may store one. The field order is the
// canonical byte order. Every field is a string; none names a customer, a
// secret or a URL.
export const previewDispatchSchema = "workspace-preview-dispatch/v1";
const dispatchFields = Object.freeze([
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
  "observed_at",
]);
export const maxPreviewDispatchBytes = 4 * 1024;
const dispatchPrefix = "preview-e2e-dispatches/v1/";

const isHexDigest = (value) => typeof value === "string" && hexDigestPattern.test(value);

/**
 * The object that holds the one E2E dispatch intent of an environment's
 * runtime generation at one head for one observed run history, outside every
 * other record and Alchemy stack prefix.
 * @param {string} environmentId
 * @param {string} headSha a full lowercase commit SHA
 * @param {string} generation the runtime generation: 64 lowercase hex characters
 * @param {string} historyDigest the observed run history: 64 lowercase hex characters
 */
export const previewDispatchKey = (environmentId, headSha, generation, historyDigest) => {
  if (typeof environmentId !== "string" || !environmentIdPattern.test(environmentId)) {
    throw new TypeError("Invalid environment ID.");
  }
  if (typeof headSha !== "string" || !shaPattern.test(headSha)) throw new TypeError("Invalid head SHA.");
  if (!isHexDigest(generation)) throw new TypeError("Invalid runtime generation.");
  if (!isHexDigest(historyDigest)) throw new TypeError("Invalid history digest.");
  return `${dispatchPrefix}${environmentId}/${headSha}/${generation}/${historyDigest}.json`;
};

/** The environment, head, runtime generation and history digest of exactly a dispatch key, else `undefined`. */
export const parsePreviewDispatchKey = (key) => {
  if (typeof key !== "string" || !key.startsWith(dispatchPrefix) || !key.endsWith(".json")) return undefined;
  const parts = key.slice(dispatchPrefix.length, -".json".length).split("/");
  if (parts.length !== 4) return undefined;
  const [environmentId, headSha, generation, historyDigest] = parts;
  try {
    if (previewDispatchKey(environmentId, headSha, generation, historyDigest) !== key) return undefined;
  } catch {
    return undefined;
  }
  return { environmentId, headSha, generation, historyDigest };
};

/** Both canonical selections, neither `none`, the dispatched one within the requested one. */
const coveredFlows = (requested, dispatched) => {
  const request = canonicalCoverageFlows(requested);
  const dispatch = canonicalCoverageFlows(dispatched);
  return Boolean(request && dispatch && request.kind !== "none" && dispatch.kind !== "none" &&
    diffFlowIds(dispatch.selected, request.selected).length === 0);
};

/**
 * A copy of `entry`, only when it is a plain object of exactly the canonical
 * string fields in canonical order, each read once, bound to `scope`: its
 * repository, PR, environment, head, runtime generation and history and, when
 * the scope names them, its branch and deployment.
 * @param {unknown} entry
 * @param {{ repositoryId: string, prNumber: string, environmentId: string,
 *   headSha: string, generation: string, historyDigest: string,
 *   headRef?: string, deploymentId?: string }} scope
 */
export const canonicalPreviewDispatch = (entry, scope) => {
  if (types.isProxy(entry)) return undefined;
  const copy = canonicalFields(entry, dispatchFields);
  if (!copy || typeof scope?.headSha !== "string" || !isHexDigest(scope.generation) ||
      !isHexDigest(scope.historyDigest)) return undefined;
  const valid =
    copy.schema === previewDispatchSchema &&
    copy.repository_id === scope.repositoryId &&
    copy.pr_number === scope.prNumber &&
    copy.environment_id === scope.environmentId &&
    requestableRef(copy.head_ref) &&
    (scope.headRef === undefined || copy.head_ref === scope.headRef) &&
    shaPattern.test(copy.head_sha) && copy.head_sha === scope.headSha &&
    deploymentPattern.test(copy.deployment_id) &&
    (scope.deploymentId === undefined || copy.deployment_id === scope.deploymentId) &&
    copy.generation === scope.generation &&
    decimalPattern.test(copy.approval_generation) &&
    isGitHubIdString(copy.workflow_id) &&
    shaPattern.test(copy.controller_sha) && copy.controller_sha !== copy.head_sha &&
    isGitHubIdString(copy.run_id) &&
    copy.run_attempt === "1" &&
    isGitHubIdString(copy.e2e_workflow_id) && copy.e2e_workflow_id !== copy.workflow_id &&
    coveredFlows(copy.requested_flows, copy.flows) &&
    copy.history_digest === scope.historyDigest &&
    isHexDigest(copy.publication_digest) &&
    isIsoInstant(copy.observed_at);
  return valid ? copy : undefined;
};

export const decodePreviewDispatch = (bytes, scope) =>
  decodeCanonical(bytes, maxPreviewDispatchBytes, (entry) => canonicalPreviewDispatch(entry, scope));
