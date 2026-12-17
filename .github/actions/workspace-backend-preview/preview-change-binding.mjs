// Read-only evidence that one PR's preview moved from an approved head A to a
// new head B on the same branch, Neon branch and database.
//
// `readPreviewChangeBinding` takes the new canonical desired environment B
// and the exact seven-field approval still stored for the serving revision
// A. It derives A's canonical desired environment from that row and requires
// both to name the same PR, environment, repository, head ref and Neon
// project, at distinct SHAs with distinct revision tags. It then reads A and
// B through the protected deployment binding reader, twice each, and accepts
// only when both reads of each agree and:
// - A still has exactly the approved Vercel deployment and Neon branch;
// - B has a different protected deployment at its own head, on the same Neon
//   branch with the same read-write database endpoint;
// - the two deployment origins differ.
//
// It resolves to `{ previous, previousBinding, nextBinding, nextApproval }`:
// A's canonical desired environment, the two private bindings and B's
// proposed approval derived from the live evidence. Any configuration error,
// same-head redeploy, drift, malformed answer or ambiguity resolves to
// `undefined`, without a reason, an origin or provider detail. It never
// writes and grants no right to write: the caller owns every transition.
import { isDeepStrictEqual } from "node:util";
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { approvalKeys, exactApprovalRow } from "./approval-record.mjs";
import { copyDataFields, hasExactKeys, isObject } from "./inventory-evidence.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";
import { currentBuildApproval } from "./provider-inventory.mjs";
import { previewDeploymentBindingReader } from "./provider-discovery.mjs";

const inputKeys = ["desired", "approval", "credentials", "neonProjectId", "request"];
const credentialKeys = ["GH_TOKEN", "VERCEL_CLIENT_ID", "VERCEL_CLIENT_SECRET", "VERCEL_INSTALLATION_ID", "NEON_API_KEY"];
const bindingKeys = ["vercel_deployment_id", "neon_project_id", "neon_branch_id", "database_endpoint", "deployment_origin"];

/** A fresh copy of `value` with exactly `keys`, in that order. */
const ordered = (value, keys) => Object.fromEntries(keys.map((key) => [key, value[key]]));

/** The canonical desired environment the approval row names, or `undefined`. */
const approvedDesired = (row) => {
  try {
    return canonicalDesired(desiredPreviewEnvironment({
      repository_id: row.repository_id,
      pr_number: row.pr_number,
      head_sha: row.head_sha,
      head_ref: row.head_ref,
    }));
  } catch {
    return undefined;
  }
};

/** Whether `next` is a new head of the same PR, head ref and environment as `previous`. */
const isHeadChange = (previous, next) =>
  previous.environment_id === next.environment_id &&
  isDeepStrictEqual(previous.resources, next.resources) &&
  isDeepStrictEqual(previous.branch, next.branch) &&
  previous.version.head_sha !== next.version.head_sha &&
  previous.version.revision_tag !== next.version.revision_tag;

/** A binding with exactly the reader's string fields, or `undefined`. */
const exactBinding = (binding) =>
  isObject(binding) && hasExactKeys(binding, bindingKeys) &&
  bindingKeys.every((key) => typeof binding[key] === "string" && binding[key].length > 0)
    ? ordered(binding, bindingKeys)
    : undefined;

/** Snapshots every input before anything awaits; `undefined` on any doubt. */
const snapshot = (value) => {
  const input = copyDataFields(value, inputKeys);
  if (!input || typeof input.request !== "function") return;
  const { request } = input;
  const approval = copyDataFields(input.approval, approvalKeys);
  if (!approval) return;
  const copy = structuredClone({
    desired: input.desired,
    approval,
    neonProjectId: input.neonProjectId,
    credentials: isObject(input.credentials)
      ? Object.fromEntries(credentialKeys.map((key) => [key, input.credentials[key]]))
      : undefined,
  });
  return { ...copy, request };
};

/**
 * The verified binding change of one PR from its approved head to its new
 * head, or `undefined` on any doubt. Never throws and never writes.
 * @param {{
 *   desired: unknown,
 *   approval: unknown,
 *   credentials: Record<string, string | undefined>,
 *   neonProjectId: string,
 *   request: typeof fetch,
 * }} input
 * @returns {Promise<{
 *   previous: ReturnType<typeof desiredPreviewEnvironment>,
 *   previousBinding: Record<string, string>,
 *   nextBinding: Record<string, string>,
 *   nextApproval: import("./provider-inventory.mjs").PreviewProviderApproval,
 * } | undefined>}
 */
export async function readPreviewChangeBinding(input) {
  try {
    // Copy first: no getter or proxy runs twice, and later reads see one value.
    const copy = snapshot(input);
    if (!copy) return undefined;
    const next = canonicalDesired(copy.desired);
    const row = exactApprovalRow(copy.approval);
    if (!next || !row || !hasExactKeys(copy.approval, approvalKeys)) return undefined;
    const approval = ordered(row, approvalKeys);
    const previous = approvedDesired(approval);
    if (
      !previous ||
      !isHeadChange(previous, next) ||
      approval.neon_project_id !== copy.neonProjectId ||
      !isDeepStrictEqual(currentBuildApproval([approval], previous), approval)
    ) {
      return undefined;
    }
    // The reader snapshots the credentials before returning; nothing is sent yet.
    const read = previewDeploymentBindingReader({
      credentials: copy.credentials,
      neonProjectId: copy.neonProjectId,
      request: copy.request,
    });
    if (!read) return undefined;

    const previousBinding = exactBinding(await read(previous));
    if (!previousBinding) return undefined;
    const nextBinding = exactBinding(await read(next));
    if (!nextBinding) return undefined;
    // Both reads again: any change in between is drift.
    if (!isDeepStrictEqual(exactBinding(await read(previous)), previousBinding)) return undefined;
    if (!isDeepStrictEqual(exactBinding(await read(next)), nextBinding)) return undefined;

    if (
      previousBinding.vercel_deployment_id !== approval.vercel_deployment_id ||
      previousBinding.neon_project_id !== approval.neon_project_id ||
      previousBinding.neon_branch_id !== approval.neon_branch_id ||
      nextBinding.vercel_deployment_id === approval.vercel_deployment_id ||
      nextBinding.neon_project_id !== approval.neon_project_id ||
      nextBinding.neon_branch_id !== approval.neon_branch_id ||
      nextBinding.database_endpoint !== previousBinding.database_endpoint ||
      nextBinding.deployment_origin === previousBinding.deployment_origin
    ) {
      return undefined;
    }

    const nextApproval = exactApprovalRow({
      ...approval,
      head_sha: next.version.head_sha,
      vercel_deployment_id: nextBinding.vercel_deployment_id,
    });
    if (!nextApproval || !isDeepStrictEqual(currentBuildApproval([nextApproval], next), nextApproval)) {
      return undefined;
    }
    return structuredClone({
      previous,
      previousBinding,
      nextBinding,
      nextApproval: ordered(nextApproval, approvalKeys),
    });
  } catch {
    return undefined;
  }
}
