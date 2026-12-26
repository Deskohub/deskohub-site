// The storage boundary and the binding journal use the same canonical
// preview runtime binding. Before a protected controller binds a PR's preview
// runtime at one head, it records the intent: the approved deployment and
// Neon branch, the database writer, the digest of the frontend's callback
// origin, the image, the approval, build and secret generations it acted on,
// the digest of the binding and the workflow that acts. After binding it
// records the confirmation: the same fields, then the storage generation and
// digest of the intent it acted on and the digest of the runtime version it
// confirmed. The key identifies one environment at one
// head and one phase, and the record names its phase too; the journal also
// pins the PR's live branch. A record concludes nothing: the caller links a
// confirmation to its intent and checks the runtime itself.
import { types } from "node:util";
import { environmentIdPattern } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { approvalKeys, exactApprovalRow } from "./approval-record.mjs";
import { decimalPattern } from "./build-record.mjs";
import { canonicalFields, decodeCanonical, hexDigestPattern, isIsoInstant } from "./immutable-record.mjs";
import { requestableRef } from "./inventory-scope.mjs";
import { isGitHubIdString, shaPattern } from "./target.mjs";

// A binding record is written once and never replaced; only
// `createDeploymentBindingRecord` may store one. The field order is the
// canonical byte order. Every field is a string; none holds a binding value,
// an endpoint, a URL, a credential or a secret payload, only their digests
// and generations. Both phases share the schema; the key and the `phase`
// field name the phase, and the confirmed phase alone appends its three
// fields, so neither phase's bytes can stand in for the other's.
// v2 adds `callback_origin_digest`, so a retirement after the Vercel URL is
// gone can still match the original origin. A v1 record is never read, and it
// still occupies its key. Keys stay under `preview-runtime-bindings/v1/`.
export const deploymentBindingSchema = "workspace-preview-runtime-binding/v2";

/** The two phases of one binding, in order. */
export const deploymentBindingPhases = Object.freeze(["intent", "confirmed"]);

const intentFields = Object.freeze([
  "schema",
  "repository_id",
  "pr_number",
  "environment_id",
  "head_sha",
  "head_ref",
  "vercel_deployment_id",
  "neon_project_id",
  "neon_branch_id",
  "writer_endpoint",
  "callback_origin_digest",
  "image_digest",
  "approval_generation",
  "build_generation",
  "secret_generation",
  "binding_digest",
  "workflow_id",
  "workflow_sha",
  "run_id",
  "run_attempt",
  "phase",
  "observed_at",
]);
const confirmedFields = Object.freeze([...intentFields, "intent_generation", "intent_digest", "version_digest"]);
const phaseFields = Object.freeze({ intent: intentFields, confirmed: confirmedFields });
export const maxDeploymentBindingBytes = 4 * 1024;
const bindingPrefix = "preview-runtime-bindings/v1/";
const imageDigestPattern = /^sha256:[0-9a-f]{64}$/;

/** Whether `phase` is exactly one of the binding phases, as a primitive string. */
export const isDeploymentBindingPhase = (phase) =>
  typeof phase === "string" && deploymentBindingPhases.includes(phase);

/**
 * The object that holds one environment's binding record of one phase at one
 * head, outside every other record and Alchemy stack prefix.
 * @param {string} environmentId
 * @param {string} headSha a full lowercase commit SHA
 * @param {"intent" | "confirmed"} phase
 */
export const deploymentBindingKey = (environmentId, headSha, phase) => {
  if (typeof environmentId !== "string" || !environmentIdPattern.test(environmentId)) {
    throw new TypeError("Invalid environment ID.");
  }
  if (typeof headSha !== "string" || !shaPattern.test(headSha)) throw new TypeError("Invalid head SHA.");
  if (!isDeploymentBindingPhase(phase)) throw new TypeError("Invalid binding phase.");
  return `${bindingPrefix}${environmentId}/${headSha}/${phase}.json`;
};

/** The environment ID, head and phase of exactly a deployment binding key, else `undefined`. */
export const parseDeploymentBindingKey = (key) => {
  if (typeof key !== "string" || !key.startsWith(bindingPrefix) || !key.endsWith(".json")) return undefined;
  const [environmentId, headSha, phase, ...rest] = key.slice(bindingPrefix.length, -".json".length).split("/");
  if (rest.length !== 0 || !environmentIdPattern.test(environmentId) || !shaPattern.test(headSha ?? "") ||
      !isDeploymentBindingPhase(phase)) return undefined;
  return deploymentBindingKey(environmentId, headSha, phase) === key ? { environmentId, headSha, phase } : undefined;
};

/**
 * A copy of `entry`, only when it is a plain object, not a proxy, of exactly
 * the canonical string fields of `scope.phase` in canonical order, each an
 * enumerable data property read once, bound to `scope`: its repository, PR,
 * environment, head, phase and, when the scope names one, its branch. The
 * approval fields are a row the approval reader accepts on a branch that can
 * request a preview. The journal also checks that the bucket created the
 * record no earlier than its observation.
 * @param {unknown} entry
 * @param {{ repositoryId: string, prNumber: string, environmentId: string,
 *   headSha: string, phase: string, headRef?: string }} scope
 */
export const canonicalDeploymentBinding = (entry, scope) => {
  if (!isDeploymentBindingPhase(scope?.phase) || typeof scope.headSha !== "string") return undefined;
  let copy;
  try {
    if (types.isProxy(entry)) return undefined;
    copy = canonicalFields(entry, phaseFields[scope.phase]);
  } catch {
    return undefined;
  }
  if (!copy) return undefined;
  const confirmed = scope.phase === "confirmed";
  const valid =
    copy.schema === deploymentBindingSchema &&
    copy.repository_id === scope.repositoryId &&
    copy.pr_number === scope.prNumber &&
    copy.environment_id === scope.environmentId &&
    shaPattern.test(copy.head_sha) && copy.head_sha === scope.headSha &&
    requestableRef(copy.head_ref) &&
    (scope.headRef === undefined || copy.head_ref === scope.headRef) &&
    exactApprovalRow(Object.fromEntries(approvalKeys.map((field) => [field, copy[field]]))) !== undefined &&
    hexDigestPattern.test(copy.writer_endpoint) &&
    hexDigestPattern.test(copy.callback_origin_digest) &&
    imageDigestPattern.test(copy.image_digest) &&
    decimalPattern.test(copy.approval_generation) &&
    decimalPattern.test(copy.build_generation) &&
    decimalPattern.test(copy.secret_generation) &&
    hexDigestPattern.test(copy.binding_digest) &&
    isGitHubIdString(copy.workflow_id) &&
    shaPattern.test(copy.workflow_sha) &&
    isGitHubIdString(copy.run_id) &&
    copy.run_attempt === "1" &&
    copy.phase === scope.phase &&
    isIsoInstant(copy.observed_at) &&
    (!confirmed || (
      decimalPattern.test(copy.intent_generation) &&
      hexDigestPattern.test(copy.intent_digest) &&
      hexDigestPattern.test(copy.version_digest)
    ));
  return valid ? copy : undefined;
};

export const decodeDeploymentBinding = (bytes, scope) =>
  decodeCanonical(bytes, maxDeploymentBindingBytes, (entry) => canonicalDeploymentBinding(entry, scope));
