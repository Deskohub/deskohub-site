// The storage boundary and the handoff controller use the same canonical
// preview change. Before a protected controller moves a PR's preview from its
// outgoing head to the incoming one, it records both: the incoming head and
// Vercel deployment it approves, and the outgoing head, deployment and image
// it replaces. The key identifies one environment at one incoming head; the
// controller also pins the PR's live branch. A change concludes nothing: only
// a later independent operation with fresh authority and a fresh read of every
// provider can conclude the handoff.
import {
  environmentIdPattern,
  previewEnvironmentVersion,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { approvalKeys, exactApprovalRow } from "./approval-record.mjs";
import { decimalPattern } from "./build-record.mjs";
import { canonicalFields, decodeCanonical, hexDigestPattern, isIsoInstant } from "./immutable-record.mjs";
import { isObject } from "./inventory-evidence.mjs";
import { shaPattern } from "./target.mjs";

// A change is written once and never replaced; only
// `createPreviewChangeRecord` may store one. The field order is the canonical
// byte order. Every field is a string; none names a customer, a secret or a
// URL. `head_sha` and `vercel_deployment_id` are the incoming head's; the
// `previous_*` fields are the outgoing head's.
//
// `previous_callback_origin_digest` and `callback_origin_digest` are the
// `sha256Hex` digests of the outgoing and incoming heads' verified canonical
// callback origins: bare lowercase hex, never the origins themselves, and
// never equal. A history links each change's outgoing digest to the previous
// change's incoming one.
//
// The first handoff of a preview keeps the original form. A handoff after an
// earlier completed one uses the successive form: the same fields under its
// own schema, then `previous_publication_digest`, the digest of the previous
// change and publishing record. Both forms share one key per incoming head,
// so neither can replay or replace the other; the caller decides which form a
// history needs.
//
// Changes under the earlier schemas, without callback origin digests, are
// never read; their key stays taken.
export const previewChangeSchema = "workspace-preview-change/v3";
export const successivePreviewChangeSchema = "workspace-preview-change/v4";
const changeFields = Object.freeze([
  "schema",
  "repository_id",
  "pr_number",
  "environment_id",
  "head_sha",
  "head_ref",
  "vercel_deployment_id",
  "neon_project_id",
  "neon_branch_id",
  "previous_head_sha",
  "previous_deployment_id",
  "previous_image_digest",
  "previous_callback_origin_digest",
  "callback_origin_digest",
  "writer_endpoint",
  "approval_generation",
  "build_generation",
  "previous_digest",
  "workflow_id",
  "run_id",
  "run_attempt",
  "controller_sha",
  "observed_at",
]);
const successiveChangeFields = Object.freeze([...changeFields, "previous_publication_digest"]);
export const maxPreviewChangeBytes = 4 * 1024;
const changePrefix = "preview-changes/v1/";
const imageDigestPattern = /^sha256:[0-9a-f]{64}$/;

/**
 * The object that holds one environment's change to one incoming head,
 * outside every other record and Alchemy stack prefix.
 * @param {string} environmentId
 * @param {string} headSha the incoming head: a full lowercase commit SHA
 */
export const previewChangeKey = (environmentId, headSha) => {
  if (typeof environmentId !== "string" || !environmentIdPattern.test(environmentId)) {
    throw new TypeError("Invalid environment ID.");
  }
  if (typeof headSha !== "string" || !shaPattern.test(headSha)) throw new TypeError("Invalid head SHA.");
  return `${changePrefix}${environmentId}/${headSha}.json`;
};

/** The environment ID and incoming head of exactly a preview change key, else `undefined`. */
export const parsePreviewChangeKey = (key) => {
  if (typeof key !== "string" || !key.startsWith(changePrefix) || !key.endsWith(".json")) return undefined;
  const [environmentId, headSha, ...rest] = key.slice(changePrefix.length, -".json".length).split("/");
  if (rest.length !== 0 || !environmentIdPattern.test(environmentId) || !shaPattern.test(headSha)) return undefined;
  return previewChangeKey(environmentId, headSha) === key ? { environmentId, headSha } : undefined;
};

/** Whether `approval` is exactly a seven-field row the approval reader accepts. */
const isExactApproval = (approval) => {
  const row = exactApprovalRow(approval);
  return row !== undefined && approvalKeys.every((field) => row[field] === approval[field]);
};

/** The incoming and outgoing approvals a change names, as seven-field rows. */
export const approvalsOf = (copy) => {
  const shared = {
    repository_id: copy.repository_id,
    pr_number: copy.pr_number,
    head_ref: copy.head_ref,
    neon_project_id: copy.neon_project_id,
    neon_branch_id: copy.neon_branch_id,
  };
  const row = (headSha, deploymentId) =>
    Object.fromEntries(approvalKeys.map((field) =>
      [field, field === "head_sha" ? headSha : field === "vercel_deployment_id" ? deploymentId : shared[field]]));
  return [row(copy.head_sha, copy.vercel_deployment_id), row(copy.previous_head_sha, copy.previous_deployment_id)];
};

/** The revision tags of the two heads, only when both derive. */
const revisionTags = (environmentId, heads) => {
  try {
    return heads.map((headSha) => previewEnvironmentVersion(environmentId, headSha).revision_tag);
  } catch {
    return undefined;
  }
};

/**
 * A copy of the string fields of one form, only when `entry` is a plain object
 * of exactly that form's fields in canonical order and names that form's
 * schema. The entry's own properties are snapshotted once, as descriptors, so
 * no getter runs and nothing is read twice; the two forms differ in length,
 * so at most one can match.
 */
const changeForm = (entry) => {
  if (!isObject(entry) || Object.getPrototypeOf(entry) !== Object.prototype) return undefined;
  const snapshot = Object.create(Object.prototype, Object.getOwnPropertyDescriptors(entry));
  const first = canonicalFields(snapshot, changeFields);
  if (first) return first.schema === previewChangeSchema ? first : undefined;
  const successive = canonicalFields(snapshot, successiveChangeFields);
  return successive?.schema === successivePreviewChangeSchema &&
    hexDigestPattern.test(successive.previous_publication_digest)
    ? successive
    : undefined;
};

/**
 * A copy of `entry`, only when it is a plain object of exactly the canonical
 * string fields of one form in canonical order, each read once, bound to
 * `scope`, whose incoming and outgoing approvals are rows the approval reader
 * accepts for this repository, with distinct heads, deployments, revision
 * tags and callback origin digests.
 * @param {unknown} entry
 * @param {{ repositoryId: string, prNumber: string, environmentId: string,
 *   headSha: string, headRef?: string }} scope
 */
export const canonicalPreviewChange = (entry, scope) => {
  let copy;
  try {
    copy = changeForm(entry);
  } catch {
    return undefined;
  }
  if (!copy || typeof scope?.headSha !== "string") return undefined;
  const tags = revisionTags(copy.environment_id, [copy.head_sha, copy.previous_head_sha]);
  const valid =
    copy.repository_id === scope.repositoryId &&
    copy.pr_number === scope.prNumber &&
    copy.environment_id === scope.environmentId &&
    shaPattern.test(copy.head_sha) && copy.head_sha === scope.headSha &&
    (scope.headRef === undefined || copy.head_ref === scope.headRef) &&
    approvalsOf(copy).every(isExactApproval) &&
    shaPattern.test(copy.previous_head_sha) &&
    copy.previous_head_sha !== copy.head_sha &&
    copy.previous_deployment_id !== copy.vercel_deployment_id &&
    tags !== undefined && tags[0] !== tags[1] &&
    imageDigestPattern.test(copy.previous_image_digest) &&
    hexDigestPattern.test(copy.previous_callback_origin_digest) &&
    hexDigestPattern.test(copy.callback_origin_digest) &&
    copy.previous_callback_origin_digest !== copy.callback_origin_digest &&
    hexDigestPattern.test(copy.writer_endpoint) &&
    decimalPattern.test(copy.approval_generation) &&
    decimalPattern.test(copy.build_generation) &&
    hexDigestPattern.test(copy.previous_digest) &&
    decimalPattern.test(copy.workflow_id) &&
    decimalPattern.test(copy.run_id) &&
    copy.run_attempt === "1" &&
    shaPattern.test(copy.controller_sha) &&
    isIsoInstant(copy.observed_at);
  return valid ? copy : undefined;
};

export const decodePreviewChange = (bytes, scope) =>
  decodeCanonical(bytes, maxPreviewChangeBytes, (entry) => canonicalPreviewChange(entry, scope));
