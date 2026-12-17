// Request version 3 so conditional bindings are visible. IAM uses POST for
// this read. No request in this module can change a grant.
import { isIamPolicyEtag } from "../../../packages/workspace-cloud-run/src/preview-provider.mjs";
import { previewSandboxProject as project } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { fail, isObject, isString } from "./inventory-evidence.mjs";
import { readResource } from "./provider-read.mjs";

export const iamApi = "https://iam.googleapis.com/v1";

export const readServiceAccountPolicy = async (request, accessToken, email, reason) => {
  const name = `projects/${project}/serviceAccounts/${encodeURIComponent(email)}`;
  const policy = await readResource(
    request, accessToken, `${iamApi}/${name}:getIamPolicy?options.requestedPolicyVersion=3`,
    { method: "POST", reason }
  );
  return policy === undefined ? fail(reason) : policy;
};

export const policyEtag = (etag, reason) => isIamPolicyEtag(etag) ? etag : fail(reason);

const publicMembers = new Set(["allUsers", "allAuthenticatedUsers"]);

/**
 * Checks every binding of a policy: unconditional, no public member, and only
 * roles in `allowed`, each naming at least its `required` members and no
 * member outside its `permitted` ones. Bindings of one role are merged.
 * Fails with `<prefix>-unreadable`, `-public`, `-grants-foreign` or
 * `-grants-missing`.
 * @param {unknown} policy
 * @param {Record<string, { required: Set<string>, permitted: Set<string> }>} allowed
 * @param {string} prefix
 */
export const checkPolicyGrants = (policy, allowed, prefix) => {
  if (!isObject(policy)) return fail(`${prefix}-unreadable`);
  const bindings = policy.bindings ?? [];
  if (!Array.isArray(bindings)) return fail(`${prefix}-unreadable`);
  const granted = new Map();
  for (const binding of bindings) {
    if (!isObject(binding) || !isString(binding.role) || !Array.isArray(binding.members)) {
      return fail(`${prefix}-unreadable`);
    }
    for (const member of binding.members) {
      if (!isString(member)) return fail(`${prefix}-unreadable`);
      if (publicMembers.has(member)) return fail(`${prefix}-public`);
    }
    if (binding.condition !== undefined || !Object.hasOwn(allowed, binding.role)) {
      return fail(`${prefix}-grants-foreign`);
    }
    const members = granted.get(binding.role) ?? new Set();
    for (const member of binding.members) members.add(member);
    granted.set(binding.role, members);
  }
  for (const [role, { required, permitted }] of Object.entries(allowed)) {
    const members = granted.get(role) ?? new Set();
    if ([...members].some((member) => !permitted.has(member))) {
      return fail(`${prefix}-grants-foreign`);
    }
    if ([...required].some((member) => !members.has(member))) {
      return fail(`${prefix}-grants-missing`);
    }
  }
};

const policyKeys = new Set(["version", "etag", "bindings"]);
const policyVersions = new Set([0, 1, 3]);

/**
 * Checks a policy's envelope: an object with no field but `version`, `etag`
 * and `bindings`, a known version when one is given, and a bindings list
 * when one is given. Fails with `reason`.
 */
export const checkPolicyEnvelope = (policy, reason) => {
  if (
    !isObject(policy) ||
    !Object.keys(policy).every((key) => policyKeys.has(key)) ||
    (Object.hasOwn(policy, "version") && !policyVersions.has(policy.version)) ||
    (Object.hasOwn(policy, "bindings") && !Array.isArray(policy.bindings))
  ) {
    return fail(reason);
  }
};

// Google may omit empty bindings. For a service or secret, reject a
// version-zero policy even when it would be valid for an account.
export const emptyPolicyEtag = (policy, reason) => {
  checkPolicyEnvelope(policy, reason);
  if (policy.version === 0 || policy.bindings?.length) return fail(reason);
  return policyEtag(policy.etag, reason);
};
