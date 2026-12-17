// Deletes one retired service account of one PR's on-demand preview, once,
// by its immutable unique ID.
//
// The cleanup controller calls this only after it has removed every consumer
// and grant of the account under the stage's exclusive lease. This module
// reads no project, Cloud Run, state or lease resource and repairs nothing.
// It proves only the account itself:
// - the live account at the role's canonical email is the stage's own, with
//   the unique ID the controller pinned from an earlier read of this PR;
// - its direct IAM policy is empty and still carries the etag the
//   controller pinned.
// It then asks `authorize` once, reads the policy and the identity again,
// in that order, and sends at most one DELETE naming the unique ID in the
// sandbox project. The identity reads before and after the second policy
// read keep that read on the pinned account. A recreated account of the
// same email has another unique ID, so the DELETE can never reach it. The
// email and the `-` project wildcard are never used to delete. A final read
// must find Google's own NOT_FOUND at the canonical email.
//
// No request is retried or redirected, and no provider message, name or
// payload leaves this module.
import { previewAccountLogicalIds, previewSandboxProject as project } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { isIamPolicyEtag } from "../../../packages/workspace-cloud-run/src/preview-provider.mjs";
import { verifyLiveAccount } from "./account-inventory.mjs";
import { checkPolicyEnvelope, iamApi, readServiceAccountPolicy } from "./iam-policy.mjs";
import { accessTokenPattern, accountUniqueIdPattern, copyDataFields, fail, isEmptyRecord } from "./inventory-evidence.mjs";
import { canonicalPreviewStage } from "./preview-state.mjs";
import { readProviderJson, readResource } from "./provider-read.mjs";

const reason = "account-deletion-unverified";
const optionKeys = ["desired", "role", "uniqueId", "policyEtag", "accessToken", "request", "authorize"];
const roles = Object.freeze(Object.keys(previewAccountLogicalIds));
// Google answers a deleted account with an empty JSON object.
const maxDeleteBodyBytes = 64;

/** Every option, checked and copied before the first request, or `undefined`. */
const snapshot = (options) => {
  const copy = copyDataFields(options, optionKeys);
  if (!copy) return;
  const { desired: input, role, uniqueId, policyEtag, accessToken, request, authorize } = copy;
  const desired = canonicalPreviewStage(input);
  if (
    !desired ||
    Object.keys(desired.resources.service_accounts).sort().join() !== [...roles].sort().join() ||
    typeof role !== "string" ||
    !roles.includes(role) ||
    typeof uniqueId !== "string" ||
    !accountUniqueIdPattern.test(uniqueId) ||
    !isIamPolicyEtag(policyEtag) ||
    typeof accessToken !== "string" ||
    !accessTokenPattern.test(accessToken) ||
    typeof request !== "function" ||
    typeof authorize !== "function"
  ) {
    return undefined;
  }
  const email = desired.resources.service_accounts[role];
  return { desired, role, uniqueId, policyEtag, accessToken, request, authorize, email };
};

/** The direct policy has no binding and still carries the pinned etag. */
const checkEmptyPolicy = async ({ request, accessToken, email, policyEtag }) => {
  const policy = await readServiceAccountPolicy(request, accessToken, email, reason);
  checkPolicyEnvelope(policy, reason);
  if ((policy.bindings ?? []).length !== 0 || policy.etag !== policyEtag) fail(reason);
};

const checkIdentity = ({ desired, request, accessToken, role, uniqueId }) =>
  verifyLiveAccount({ desired, request, accessToken }, role, uniqueId);

/** One DELETE by unique ID. Only a 200 with an empty JSON object counts. */
const deleteByUniqueId = async ({ request, accessToken, uniqueId }) => {
  const url = `${iamApi}/projects/${project}/serviceAccounts/${uniqueId}`;
  const { status, body } = await readProviderJson(request, accessToken, url, {
    method: "DELETE",
    reason,
    maxBytes: maxDeleteBodyBytes,
  });
  if (status !== 200 || !isEmptyRecord(body)) fail(reason);
};

/** Google's own NOT_FOUND at the canonical email, and nothing else. */
const checkGone = async ({ request, accessToken, email }) => {
  const account = await readResource(
    request,
    accessToken,
    `${iamApi}/projects/${project}/serviceAccounts/${encodeURIComponent(email)}`,
    { reason }
  );
  if (account !== undefined) fail(reason);
};

/**
 * Deletes the PR's retired account for `role`, after proving it is the
 * pinned, empty-policy account and after `authorize()` resolves to exactly
 * `true`. Calls `authorize` at most once, with no argument, and sends at
 * most one DELETE. Resolves `true` only when that DELETE returned 200 `{}`
 * and the account's email then reads as Google's NOT_FOUND. Resolves
 * `false` on refused input, any failed, uncertain or unexpected read, a
 * changed identity or policy, a refused or failed authorization, and an
 * ambiguous DELETE. Never throws.
 * @param {{
 *   desired: ReturnType<typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs").desiredPreviewEnvironment>,
 *   role: keyof typeof previewAccountLogicalIds,
 *   uniqueId: string,
 *   policyEtag: string,
 *   accessToken: string,
 *   request: typeof fetch,
 *   authorize: () => Promise<boolean> | boolean,
 * }} options
 * @returns {Promise<boolean>}
 */
export const deleteRetiredPreviewAccount = (options) => {
  let target;
  try {
    target = snapshot(options);
  } catch {
    target = undefined;
  }
  return target ? deleteAccount(target) : Promise.resolve(false);
};

async function deleteAccount(target) {
  try {
    await checkIdentity(target);
    await checkEmptyPolicy(target);
    const { authorize } = target;
    if ((await authorize()) !== true) return false;
    await checkEmptyPolicy(target);
    await checkIdentity(target);
    await deleteByUniqueId(target);
    await checkGone(target);
    return true;
  } catch {
    return false;
  }
}
