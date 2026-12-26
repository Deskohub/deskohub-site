// The storage boundary and the migration journal use the same canonical
// preview migration. Before a protected controller applies the checked
// database migration of a PR's preview at one head, it records the intent:
// the approved deployment and Neon branch, the database writer, the image
// that carries the migration, the approval and build generations it acted on,
// the digest of the checked plan and the schema digest before. After the
// migration it records the confirmation: the same fields, then the storage
// generation and digest of the intent it acted on and the schema digest after.
// A checked migration with nothing to apply leaves both schema digests equal.
// The key identifies one environment at one head and one phase; the journal
// also pins the PR's live branch. A record concludes nothing: the caller links
// a confirmation to its intent and checks the database itself.
import { types } from "node:util";
import { environmentIdPattern } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { approvalKeys, exactApprovalRow } from "./approval-record.mjs";
import { decimalPattern } from "./build-record.mjs";
import { canonicalFields, decodeCanonical, hexDigestPattern, isIsoInstant } from "./immutable-record.mjs";
import { requestableRef } from "./inventory-scope.mjs";
import { isGitHubIdString, shaPattern } from "./target.mjs";

// A migration record is written once and never replaced; only
// `createPreviewMigrationRecord` may store one. The field order is the
// canonical byte order. Every field is a string; none names a customer, a
// secret, a URL, SQL or database content. Both phases share the schema; the
// key names the phase, and the confirmed phase alone appends its three
// fields, so neither phase's bytes can stand in for the other's.
export const previewMigrationSchema = "workspace-preview-migration/v1";

/** The two phases of one migration, in order. */
export const previewMigrationPhases = Object.freeze(["intent", "confirmed"]);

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
  "image_digest",
  "approval_generation",
  "build_generation",
  "plan_digest",
  "before_digest",
  "workflow_id",
  "run_id",
  "run_attempt",
  "controller_sha",
  "observed_at",
]);
const confirmedFields = Object.freeze([...intentFields, "intent_generation", "intent_digest", "after_digest"]);
const phaseFields = Object.freeze({ intent: intentFields, confirmed: confirmedFields });
export const maxPreviewMigrationBytes = 4 * 1024;
const migrationPrefix = "preview-migrations/v1/";
const imageDigestPattern = /^sha256:[0-9a-f]{64}$/;

/** Whether `phase` is exactly one of the migration phases, as a primitive string. */
export const isPreviewMigrationPhase = (phase) =>
  typeof phase === "string" && previewMigrationPhases.includes(phase);

/**
 * The object that holds one environment's migration record of one phase at
 * one head, outside every other record and Alchemy stack prefix.
 * @param {string} environmentId
 * @param {string} headSha a full lowercase commit SHA
 * @param {"intent" | "confirmed"} phase
 */
export const previewMigrationKey = (environmentId, headSha, phase) => {
  if (typeof environmentId !== "string" || !environmentIdPattern.test(environmentId)) {
    throw new TypeError("Invalid environment ID.");
  }
  if (typeof headSha !== "string" || !shaPattern.test(headSha)) throw new TypeError("Invalid head SHA.");
  if (!isPreviewMigrationPhase(phase)) throw new TypeError("Invalid migration phase.");
  return `${migrationPrefix}${environmentId}/${headSha}/${phase}.json`;
};

/** The environment ID, head and phase of exactly a preview migration key, else `undefined`. */
export const parsePreviewMigrationKey = (key) => {
  if (typeof key !== "string" || !key.startsWith(migrationPrefix) || !key.endsWith(".json")) return undefined;
  const [environmentId, headSha, phase, ...rest] = key.slice(migrationPrefix.length, -".json".length).split("/");
  if (rest.length !== 0 || !environmentIdPattern.test(environmentId) || !shaPattern.test(headSha ?? "") ||
      !isPreviewMigrationPhase(phase)) return undefined;
  return previewMigrationKey(environmentId, headSha, phase) === key ? { environmentId, headSha, phase } : undefined;
};

/** Whether the seven approval fields of `copy` are exactly a row the approval reader accepts. */
const namesExactApproval = (copy) => {
  const approval = Object.fromEntries(approvalKeys.map((field) => [field, copy[field]]));
  const row = exactApprovalRow(approval);
  return row !== undefined && approvalKeys.every((field) => row[field] === approval[field]);
};

/**
 * A copy of `entry`, only when it is a plain object, not a proxy, of exactly
 * the canonical string fields of `scope.phase` in canonical order, each an
 * enumerable data property read once, bound to `scope`: its repository, PR,
 * environment, head and, when the scope names one, its branch. The approval
 * fields are a row the approval reader accepts on a branch that can request a
 * preview. The journal also checks that the bucket created the record no
 * earlier than its observation.
 * @param {unknown} entry
 * @param {{ repositoryId: string, prNumber: string, environmentId: string,
 *   headSha: string, phase: string, headRef?: string }} scope
 */
export const canonicalPreviewMigration = (entry, scope) => {
  if (!isPreviewMigrationPhase(scope?.phase) || typeof scope.headSha !== "string") return undefined;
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
    copy.schema === previewMigrationSchema &&
    copy.repository_id === scope.repositoryId &&
    copy.pr_number === scope.prNumber &&
    copy.environment_id === scope.environmentId &&
    shaPattern.test(copy.head_sha) && copy.head_sha === scope.headSha &&
    requestableRef(copy.head_ref) &&
    (scope.headRef === undefined || copy.head_ref === scope.headRef) &&
    namesExactApproval(copy) &&
    hexDigestPattern.test(copy.writer_endpoint) &&
    imageDigestPattern.test(copy.image_digest) &&
    decimalPattern.test(copy.approval_generation) &&
    decimalPattern.test(copy.build_generation) &&
    hexDigestPattern.test(copy.plan_digest) &&
    hexDigestPattern.test(copy.before_digest) &&
    isGitHubIdString(copy.workflow_id) &&
    isGitHubIdString(copy.run_id) &&
    copy.run_attempt === "1" &&
    shaPattern.test(copy.controller_sha) &&
    isIsoInstant(copy.observed_at) &&
    (!confirmed || (
      decimalPattern.test(copy.intent_generation) &&
      hexDigestPattern.test(copy.intent_digest) &&
      hexDigestPattern.test(copy.after_digest)
    ));
  return valid ? copy : undefined;
};

export const decodePreviewMigration = (bytes, scope) =>
  decodeCanonical(bytes, maxPreviewMigrationBytes, (entry) => canonicalPreviewMigration(entry, scope));
