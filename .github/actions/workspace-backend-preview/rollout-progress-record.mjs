// The storage boundary and the rollout journal use the same canonical rollout
// progress. While a protected controller rolls a PR's preview forward to an
// incoming head, it records each completed step once: which change it belongs
// to, the generation the step replaced and the digests before and after it.
// The key identifies one environment at one incoming head and one step. A
// progress record concludes nothing: the controller links each record to its
// change and checks the effective state itself.
import { environmentIdPattern, previewRolloutOrder } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { decimalPattern } from "./build-record.mjs";
import { canonicalFields, decodeCanonical, hexDigestPattern, isIsoInstant } from "./immutable-record.mjs";
import { shaPattern } from "./target.mjs";

// A progress record is written once and never replaced; only
// `createRolloutProgressRecord` may store one. The field order is the
// canonical byte order. Every field is a string; none names a customer, a
// secret or a URL. `head_sha` is the incoming head.
export const rolloutProgressSchema = "workspace-preview-rollout/v1";

/** The rollout steps, in rollout order. */
export const rolloutProgressSteps = Object.freeze([
  "image",
  ...previewRolloutOrder,
  "api-access",
  "frontend-access",
  "publishing",
]);

const progressFields = Object.freeze([
  "schema",
  "repository_id",
  "pr_number",
  "environment_id",
  "head_sha",
  "step",
  "change_generation",
  "previous_generation",
  "build_generation",
  "change_digest",
  "before_digest",
  "after_digest",
  "image_digest",
  "workflow_id",
  "run_id",
  "run_attempt",
  "controller_sha",
  "observed_at",
]);
// Only the fully published record needs to outlive its exact IAM graph.
const publishedFields = Object.freeze([...progressFields, "identity_digest", "stage_digest"]);
export const maxRolloutProgressBytes = 4 * 1024;
const progressPrefix = "preview-rollouts/v1/";
const imageDigestPattern = /^sha256:[0-9a-f]{64}$/;

/** Whether `step` is exactly one of the rollout steps, as a primitive string. */
export const isRolloutProgressStep = (step) => typeof step === "string" && rolloutProgressSteps.includes(step);

/**
 * The object that holds one environment's progress of one step towards one
 * incoming head, outside every other record and Alchemy stack prefix.
 * @param {string} environmentId
 * @param {string} headSha the incoming head: a full lowercase commit SHA
 * @param {string} step one of `rolloutProgressSteps`
 */
export const rolloutProgressKey = (environmentId, headSha, step) => {
  if (typeof environmentId !== "string" || !environmentIdPattern.test(environmentId)) {
    throw new TypeError("Invalid environment ID.");
  }
  if (typeof headSha !== "string" || !shaPattern.test(headSha)) throw new TypeError("Invalid head SHA.");
  if (!isRolloutProgressStep(step)) throw new TypeError("Invalid rollout step.");
  return `${progressPrefix}${environmentId}/${headSha}/${step}.json`;
};

/** The environment ID, incoming head and step of exactly a rollout progress key, else `undefined`. */
export const parseRolloutProgressKey = (key) => {
  if (typeof key !== "string" || !key.startsWith(progressPrefix) || !key.endsWith(".json")) return undefined;
  const [environmentId, headSha, step, ...rest] = key.slice(progressPrefix.length, -".json".length).split("/");
  if (rest.length !== 0 || !environmentIdPattern.test(environmentId) || !shaPattern.test(headSha ?? "") ||
      !isRolloutProgressStep(step)) return undefined;
  return rolloutProgressKey(environmentId, headSha, step) === key ? { environmentId, headSha, step } : undefined;
};

/**
 * A copy of `entry`, only when it is a plain object of exactly the canonical
 * string fields in canonical order, each read once, bound to `scope`: its
 * repository, PR, environment, incoming head and step. Only the image step
 * starts a change, so only its change and previous generations are equal.
 * @param {unknown} entry
 * @param {{ repositoryId: string, prNumber: string, environmentId: string,
 *   headSha: string, step: string }} scope
 */
export const canonicalRolloutProgress = (entry, scope) => {
  const final = scope?.step === "publishing";
  const copy = canonicalFields(entry, final ? publishedFields : progressFields);
  if (!copy || typeof scope?.headSha !== "string" || !isRolloutProgressStep(scope.step)) return undefined;
  const valid =
    copy.schema === rolloutProgressSchema &&
    copy.repository_id === scope.repositoryId &&
    copy.pr_number === scope.prNumber &&
    copy.environment_id === scope.environmentId &&
    shaPattern.test(copy.head_sha) && copy.head_sha === scope.headSha &&
    copy.step === scope.step &&
    decimalPattern.test(copy.change_generation) &&
    decimalPattern.test(copy.previous_generation) &&
    (copy.change_generation === copy.previous_generation) === (copy.step === "image") &&
    decimalPattern.test(copy.build_generation) &&
    hexDigestPattern.test(copy.change_digest) &&
    (!final || (hexDigestPattern.test(copy.identity_digest) && hexDigestPattern.test(copy.stage_digest))) &&
    hexDigestPattern.test(copy.before_digest) &&
    hexDigestPattern.test(copy.after_digest) &&
    copy.before_digest !== copy.after_digest &&
    imageDigestPattern.test(copy.image_digest) &&
    decimalPattern.test(copy.workflow_id) &&
    decimalPattern.test(copy.run_id) &&
    copy.run_attempt === "1" &&
    shaPattern.test(copy.controller_sha) &&
    isIsoInstant(copy.observed_at);
  return valid ? copy : undefined;
};

export const decodeRolloutProgress = (bytes, scope) =>
  decodeCanonical(bytes, maxRolloutProgressBytes, (entry) => canonicalRolloutProgress(entry, scope));
