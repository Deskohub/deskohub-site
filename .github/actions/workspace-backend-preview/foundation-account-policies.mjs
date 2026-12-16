// Read-only check of the direct IAM policies on one PR's five service
// accounts, after the first Alchemy apply creates the accounts, queues and
// empty database secret, and before a frontend grant, Cloud Run services or
// queue publishers exist. Only the tasks invoker holds bindings then: the
// PR's API and worker runtimes may act as it, and Cloud Tasks may mint its
// tokens. Every other account's direct policy is empty.
//
// It reads each policy by the account's canonical email with the shared
// bounded getIamPolicy POST. Nothing is written. It proves only the direct
// policy on each account; inherited project or folder IAM is out of scope.
import { isDeepStrictEqual } from "node:util";
import { previewCloudTasksAgent, previewFrontendPrincipal } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { checkPolicyEnvelope, checkPolicyGrants, policyEtag, readServiceAccountPolicy } from "./iam-policy.mjs";
import { accessTokenPattern, fail, hasExactKeys, isObject } from "./inventory-evidence.mjs";
import { canonicalPreviewStage } from "./preview-state.mjs";

const accounts = Object.freeze(["api", "worker", "frontend-invoker", "tasks-invoker", "scheduler-invoker"]);
const reason = "foundation-account-policy-unverified";

const memberOf = (desired, account) => `serviceAccount:${desired.resources.service_accounts[account]}`;

/** The exact grants each account's direct policy holds after the foundation apply. */
const foundationGrants = (desired) => {
  const runtimes = new Set(["api", "worker"].map((account) => memberOf(desired, account)));
  const agent = new Set([previewCloudTasksAgent]);
  return {
    "tasks-invoker": {
      "roles/iam.serviceAccountUser": { required: runtimes, permitted: runtimes },
      "roles/iam.serviceAccountTokenCreator": { required: agent, permitted: agent },
    },
  };
};

/**
 * Exactly `allowed`: one binding per role, each with exactly the keys `role`
 * and `members`, nonempty and without a repeated member. The shared check
 * then rejects conditions, public, foreign and missing members.
 */
const checkFoundationPolicy = (policy, allowed) => {
  checkPolicyEnvelope(policy, reason);
  const bindings = policy.bindings ?? [];
  const roles = new Set();
  for (const binding of bindings) {
    if (
      !isObject(binding) ||
      !hasExactKeys(binding, ["role", "members"]) ||
      roles.has(binding.role) ||
      !Array.isArray(binding.members) ||
      binding.members.length === 0 ||
      new Set(binding.members).size !== binding.members.length
    ) {
      return fail(reason);
    }
    roles.add(binding.role);
  }
  checkPolicyGrants(policy, allowed, reason);
  return policyEtag(policy.etag, reason);
};

/**
 * The direct IAM policy etag of each of the PR's service accounts, keyed by
 * its canonical role, when every policy is exactly the foundation's:
 * - `tasks-invoker`: `roles/iam.serviceAccountUser` for exactly the PR's API
 *   and worker runtimes, and `roles/iam.serviceAccountTokenCreator` for
 *   exactly the Cloud Tasks service agent, unconditional;
 * - every other account: no binding.
 * Each etag is canonical base64. Returns `undefined` on refused input, a
 * missing account, a failed or uncertain read, or any other policy. Takes
 * exactly `{ desired, accessToken, request }`; `request` must be given.
 * Never throws.
 * @param {{
 *   desired: ReturnType<typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs").desiredPreviewEnvironment>,
 *   accessToken: string,
 *   request: typeof fetch,
 * }} options
 * @returns {Promise<Record<"api" | "worker" | "frontend-invoker" | "tasks-invoker" | "scheduler-invoker", string> | undefined>}
 */
export const readFoundationAccountPolicies = (options) => readPolicies(options);

// Only after the last service grant may the approved deployment appear
// on its own frontend invoker. An omitted deployment cannot select this path.
export const readInitialServiceAccountPolicies = (options, deploymentId) =>
  typeof deploymentId === "string" ? readPolicies(options, deploymentId) : Promise.resolve(undefined);

async function readPolicies(options, deploymentId) {
  try {
    if (!isObject(options) || !hasExactKeys(options, ["desired", "accessToken", "request"])) return undefined;
    const { accessToken, request } = options;
    const desired = canonicalPreviewStage(options.desired);
    if (
      !desired ||
      !isDeepStrictEqual(Object.keys(desired.resources.service_accounts).sort(), [...accounts].sort()) ||
      typeof accessToken !== "string" ||
      !accessTokenPattern.test(accessToken) ||
      typeof request !== "function"
    ) {
      return undefined;
    }
    const grants = foundationGrants(desired);
    if (deploymentId !== undefined) {
      const frontend = new Set([previewFrontendPrincipal(deploymentId)]);
      grants["frontend-invoker"] = {
        "roles/iam.workloadIdentityUser": { required: frontend, permitted: frontend },
      };
    }
    const etags = await Promise.all(
      accounts.map(async (account) => {
        const email = desired.resources.service_accounts[account];
        const policy = await readServiceAccountPolicy(request, accessToken, email, reason);
        return checkFoundationPolicy(policy, grants[account] ?? {});
      })
    );
    return Object.fromEntries(accounts.map((account, index) => [account, etags[index]]));
  } catch {
    return undefined;
  }
}
