// The storage boundary and the controller use the same canonical retirement
// record. After a PR's last queue is removed, the controller retires its
// remaining delivery one step at a time, and finally its image repository.
// An installed preview also retires its frontend record before the delivery
// steps, then its service and container records after the API service.
// Each step keeps one intent, written before the step acts, and one
// completion, written after. The key identifies a PR's step and phase. The
// controller also pins its approved head. Each record keeps the SHA-256 of the
// approved canonical deployment origin as `callback_origin_digest`, never the
// origin itself, so the whole history stays bound to it after the worker is
// gone. A v1 record has no such digest and is never read.
import {
  environmentIdPattern,
  previewDeliveryStep,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { decimalPattern } from "./build-record.mjs";
// Without fractional seconds this is a whole-second UTC instant, as GitHub reports.
import { digestPattern, isUtcTimestamp } from "./inventory-evidence.mjs";
import { canonicalFields, decodeCanonical, hexDigestPattern, isIsoInstant } from "./immutable-record.mjs";
import { shaPattern } from "./target.mjs";

// A record is written once and never replaced; only
// `createRetirementRecord` may store one. The field order is the canonical
// byte order.
export const retirementSchema = "workspace-preview-retirement/v2";
const intentFields = Object.freeze([
  "schema",
  "repository_id",
  "pr_number",
  "environment_id",
  "head_sha",
  "step_id",
  "phase",
  "drain_generation",
  "previous_generation",
  "approval_digest",
  "build_generation",
  "writer_endpoint",
  "callback_origin_digest",
  "image_digest",
  "before_digest",
  "marker_digest",
  "workflow_id",
  "run_id",
  "run_attempt",
  "controller_sha",
  "closed_at",
  "observed_at",
]);
const completionFields = Object.freeze([...intentFields, "intent_generation", "after_digest"]);
const fieldsByPhase = Object.freeze({ intent: intentFields, completion: completionFields });
export const retirementPhases = Object.freeze(Object.keys(fieldsByPhase));
export const maxRetirementBytes = 4 * 1024;
const retirementPrefix = "preview-retirements/v1/";

/** The step that retires the PR's image repository, after every delivery step. */
export const imageRepositoryStepId = "image-repository";

/**
 * The steps that retire an installed preview's own records, in the order
 * they run: its frontend record, then its service and container records.
 */
export const recordRetirementStepIds = Object.freeze(["record-frontend", "record-services", "record-container"]);

const isStepId = (stepId) =>
  typeof stepId === "string" &&
  (stepId === imageRepositoryStepId || recordRetirementStepIds.includes(stepId) ||
    previewDeliveryStep(stepId)?.id === stepId);
const isPhase = (phase) => phase === "intent" || phase === "completion";

/**
 * The object that holds one step's record of one phase in one environment,
 * outside every other record and Alchemy stack prefix.
 * @param {string} environmentId
 * @param {string} stepId a canonical delivery step ID, a record step ID or `image-repository`
 * @param {"intent" | "completion"} phase
 */
export const retirementKey = (environmentId, stepId, phase) => {
  if (typeof environmentId !== "string" || !environmentIdPattern.test(environmentId)) {
    throw new TypeError("Invalid environment ID.");
  }
  if (!isStepId(stepId)) throw new TypeError("Invalid retirement step.");
  if (!isPhase(phase)) throw new TypeError("Invalid retirement phase.");
  return `${retirementPrefix}${environmentId}/${stepId}/${phase}.json`;
};

/** The environment ID, step and phase of exactly a retirement key, else `undefined`. */
export const parseRetirementKey = (key) => {
  if (typeof key !== "string" || !key.startsWith(retirementPrefix) || !key.endsWith(".json")) return undefined;
  const [environmentId, stepId, phase, ...rest] = key.slice(retirementPrefix.length, -".json".length).split("/");
  if (rest.length !== 0 || !environmentIdPattern.test(environmentId) || !isStepId(stepId) || !isPhase(phase)) {
    return undefined;
  }
  return retirementKey(environmentId, stepId, phase) === key ? { environmentId, stepId, phase } : undefined;
};

/**
 * A copy of `entry`, only when it is a plain object of exactly the canonical
 * string fields of the scope's phase in canonical order, each read once,
 * bound to `scope`.
 * @param {unknown} entry
 * @param {{ repositoryId: string, prNumber: string, environmentId: string,
 *   stepId: string, phase: string, headSha?: string }} scope
 */
export const canonicalRetirement = (entry, scope) => {
  if (!isPhase(scope.phase) || !isStepId(scope.stepId)) return undefined;
  const copy = canonicalFields(entry, fieldsByPhase[scope.phase]);
  if (!copy) return undefined;
  const valid =
    copy.schema === retirementSchema &&
    copy.repository_id === scope.repositoryId &&
    copy.pr_number === scope.prNumber &&
    copy.environment_id === scope.environmentId &&
    shaPattern.test(copy.head_sha) && (scope.headSha === undefined || copy.head_sha === scope.headSha) &&
    copy.step_id === scope.stepId &&
    copy.phase === scope.phase &&
    decimalPattern.test(copy.drain_generation) &&
    decimalPattern.test(copy.previous_generation) &&
    hexDigestPattern.test(copy.approval_digest) &&
    decimalPattern.test(copy.build_generation) &&
    hexDigestPattern.test(copy.writer_endpoint) &&
    hexDigestPattern.test(copy.callback_origin_digest) &&
    digestPattern.test(copy.image_digest) &&
    hexDigestPattern.test(copy.before_digest) &&
    hexDigestPattern.test(copy.marker_digest) &&
    decimalPattern.test(copy.workflow_id) &&
    decimalPattern.test(copy.run_id) &&
    copy.run_attempt === "1" &&
    shaPattern.test(copy.controller_sha) &&
    isUtcTimestamp(copy.closed_at) &&
    isIsoInstant(copy.observed_at) &&
    Date.parse(copy.observed_at) >= Date.parse(copy.closed_at) &&
    (copy.phase === "intent" ||
      (decimalPattern.test(copy.intent_generation) &&
        hexDigestPattern.test(copy.after_digest) &&
        copy.after_digest !== copy.before_digest));
  return valid ? copy : undefined;
};


export const decodeRetirement = (bytes, scope) =>
  decodeCanonical(bytes, maxRetirementBytes, (entry) => canonicalRetirement(entry, scope));
