// The storage boundary and the controller use the same canonical deployment
// retirement records. Before a closed PR's Vercel preview deployments are
// removed, the controller pins one plan of every deployment it found; before
// it removes one deployment, it records that intent against the plan. The key
// identifies a PR's plan or one exact deployment ID. The controller also pins
// its approved head.
import { environmentIdPattern } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { decimalPattern } from "./build-record.mjs";
// Without fractional seconds this is a whole-second UTC instant, as GitHub reports.
import { isUtcTimestamp } from "./inventory-evidence.mjs";
import {
  canonicalFields,
  decodeCanonical,
  denseDataArray,
  hexDigestPattern,
  isIsoInstant,
  orderedDataFields,
} from "./immutable-record.mjs";
import { deploymentPattern, shaPattern } from "./target.mjs";

// A record is written once and never replaced; only
// `createDeploymentPlanRecord` and `createDeploymentRemovalRecord` may store
// one. The field order is the canonical byte order.
export const deploymentPlanSchema = "workspace-preview-deployments/v1";
export const deploymentRemovalSchema = "workspace-preview-deployment-removal/v1";
const commonFields = Object.freeze([
  "schema",
  "repository_id",
  "pr_number",
  "environment_id",
  "head_sha",
  "approval_digest",
  "cloud_generation",
  "cloud_digest",
  "workflow_id",
  "run_id",
  "run_attempt",
  "controller_sha",
  "closed_at",
  "observed_at",
]);
const planFields = Object.freeze([...commonFields, "deployments"]);
const removalFields = Object.freeze([...commonFields, "deployment_id", "plan_generation", "plan_digest"]);
const deploymentFields = Object.freeze(["id", "head", "createdAt", "state"]);
export const deploymentStates = Object.freeze(["READY", "ERROR", "CANCELED"]);
export const maxPlannedDeployments = 100;
export const maxDeploymentPlanBytes = 32 * 1024;
export const maxDeploymentRemovalBytes = 4 * 1024;
const deploymentPrefix = "preview-deployments/v1/";
const planName = "plan";

const isDeploymentId = (value) => typeof value === "string" && deploymentPattern.test(value);

const checkEnvironmentId = (environmentId) => {
  if (typeof environmentId !== "string" || !environmentIdPattern.test(environmentId)) {
    throw new TypeError("Invalid environment ID.");
  }
};

/**
 * The object that holds one environment's deployment retirement plan,
 * outside every other record and Alchemy stack prefix.
 * @param {string} environmentId
 */
export const deploymentPlanKey = (environmentId) => {
  checkEnvironmentId(environmentId);
  return `${deploymentPrefix}${environmentId}/${planName}.json`;
};

/**
 * The object that holds the removal intent of one exact deployment in one
 * environment, beside the plan.
 * @param {string} environmentId
 * @param {string} deploymentId a Vercel deployment ID
 */
export const deploymentRemovalKey = (environmentId, deploymentId) => {
  checkEnvironmentId(environmentId);
  if (!isDeploymentId(deploymentId)) throw new TypeError("Invalid deployment ID.");
  return `${deploymentPrefix}${environmentId}/${deploymentId}.json`;
};

/** The environment ID and object name of a key under the deployment prefix, else `undefined`. */
const parseDeploymentKey = (key) => {
  if (typeof key !== "string" || !key.startsWith(deploymentPrefix) || !key.endsWith(".json")) return undefined;
  const [environmentId, name, ...rest] = key.slice(deploymentPrefix.length, -".json".length).split("/");
  if (rest.length !== 0 || !environmentIdPattern.test(environmentId)) return undefined;
  return { environmentId, name };
};

/** The environment ID of exactly a deployment plan key, else `undefined`. */
export const parseDeploymentPlanKey = (key) => {
  const parsed = parseDeploymentKey(key);
  if (!parsed || parsed.name !== planName || deploymentPlanKey(parsed.environmentId) !== key) return undefined;
  return { environmentId: parsed.environmentId };
};

/** The environment ID and deployment ID of exactly a removal key, else `undefined`. */
export const parseDeploymentRemovalKey = (key) => {
  const parsed = parseDeploymentKey(key);
  if (!parsed || !isDeploymentId(parsed.name) || deploymentRemovalKey(parsed.environmentId, parsed.name) !== key) {
    return undefined;
  }
  return { environmentId: parsed.environmentId, deploymentId: parsed.name };
};

/** Whether the shared fields of a copied record are canonical and bound to `scope`. */
const validCommon = (copy, schema, scope) =>
  copy.schema === schema &&
  copy.repository_id === scope.repositoryId &&
  copy.pr_number === scope.prNumber &&
  copy.environment_id === scope.environmentId &&
  shaPattern.test(copy.head_sha) && (scope.headSha === undefined || copy.head_sha === scope.headSha) &&
  hexDigestPattern.test(copy.approval_digest) &&
  decimalPattern.test(copy.cloud_generation) &&
  hexDigestPattern.test(copy.cloud_digest) &&
  decimalPattern.test(copy.workflow_id) &&
  decimalPattern.test(copy.run_id) &&
  copy.run_attempt === "1" &&
  shaPattern.test(copy.controller_sha) &&
  isUtcTimestamp(copy.closed_at) &&
  isIsoInstant(copy.observed_at) &&
  Date.parse(copy.observed_at) >= Date.parse(copy.closed_at);

/** A copy of one planned deployment, only when canonical and created by `closedAt`. */
const canonicalDeployment = (value, closedAt) => {
  const copy = orderedDataFields(value, deploymentFields);
  if (!copy) return undefined;
  const { id, head, createdAt, state } = copy;
  const valid =
    isDeploymentId(id) &&
    typeof head === "string" && shaPattern.test(head) &&
    Number.isSafeInteger(createdAt) && createdAt > 0 && createdAt <= closedAt &&
    deploymentStates.includes(state);
  return valid ? copy : undefined;
};

/** Whether `previous` strictly precedes `next`: by creation, then by ID in code-unit order. */
const precedes = (previous, next) =>
  previous.createdAt < next.createdAt || (previous.createdAt === next.createdAt && previous.id < next.id);

/**
 * A copy of `entry`, only when it is a plain object of exactly the canonical
 * plan fields in canonical order, each read once, bound to `scope`, with a
 * dense, ordered list of distinct deployments.
 * @param {unknown} entry
 * @param {{ repositoryId: string, prNumber: string, environmentId: string, headSha?: string }} scope
 */
export const canonicalDeploymentPlan = (entry, scope) => {
  const copy = orderedDataFields(entry, planFields);
  if (!copy || !commonFields.every((field) => typeof copy[field] === "string")) return undefined;
  if (!validCommon(copy, deploymentPlanSchema, scope)) return undefined;
  const listed = denseDataArray(copy.deployments, maxPlannedDeployments);
  if (!listed) return undefined;
  const closedAt = Date.parse(copy.closed_at);
  const deployments = [];
  const ids = new Set();
  for (const value of listed) {
    const deployment = canonicalDeployment(value, closedAt);
    if (!deployment || ids.has(deployment.id)) return undefined;
    if (deployments.length > 0 && !precedes(deployments.at(-1), deployment)) return undefined;
    ids.add(deployment.id);
    deployments.push(deployment);
  }
  copy.deployments = deployments;
  return copy;
};

/**
 * A copy of `entry`, only when it is a plain object of exactly the canonical
 * removal fields in canonical order, each read once, bound to `scope` and its
 * deployment.
 * @param {unknown} entry
 * @param {{ repositoryId: string, prNumber: string, environmentId: string,
 *   deploymentId: string, headSha?: string }} scope
 */
export const canonicalDeploymentRemoval = (entry, scope) => {
  const copy = canonicalFields(entry, removalFields);
  const valid =
    copy &&
    validCommon(copy, deploymentRemovalSchema, scope) &&
    isDeploymentId(copy.deployment_id) && copy.deployment_id === scope.deploymentId &&
    decimalPattern.test(copy.plan_generation) &&
    hexDigestPattern.test(copy.plan_digest);
  return valid ? copy : undefined;
};

export const decodeDeploymentPlan = (bytes, scope) =>
  decodeCanonical(bytes, maxDeploymentPlanBytes, (entry) => canonicalDeploymentPlan(entry, scope));

export const decodeDeploymentRemoval = (bytes, scope) =>
  decodeCanonical(bytes, maxDeploymentRemovalBytes, (entry) => canonicalDeploymentRemoval(entry, scope));
