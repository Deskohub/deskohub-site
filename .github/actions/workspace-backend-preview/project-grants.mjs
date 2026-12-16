// Read-only checks of the sandbox project's grants for preview rollout and closure.
//
// `observeProjectGrants` answers whether the fixed sandbox project's own
// allow policy still names any service account of one PR's environment. It
// reads that one policy, at version 3 so conditional bindings are returned
// whole, through Cloud Resource Manager's read-only `getIamPolicy`. It never
// sets, tests or changes a policy and never follows a URL a response carries.
//
// This is the project's direct policy only. It makes no claim about effective
// access: grants inherited from a folder or the organization, grants on other
// resources, deny policies and principal access boundaries are out of scope.
//
// A member is the PR's grant when it names a service account in the sandbox
// domain whose ID starts with the PR's own prefix, `<environment ID>-`, in any
// form an allow policy carries: `serviceAccount:`, the `principal://` form, or
// the `deleted:` form with its `?uid=`. The delimiter keeps PR 1 from matching
// PR 12, and any same-prefix account counts, not only the canonical names.
// Conditional bindings count like unconditional ones.
//
// It reports `absent` only when the whole policy is well formed and no member
// names the PR's accounts; `present` when at least one does; `unknown` on any
// doubt, including a member that mentions the prefix in a form it cannot
// read. No identifier, role, provider message or count leaves this module.
//
// `observeProjectQueueEnqueuers` reads the same policy under the same evidence
// rules and answers a narrower question: does any direct binding grant the
// exact predefined role `roles/cloudtasks.enqueuer`, to any member at all,
// conditional or not? A project grant can reach every queue. We don't
// evaluate conditions, so even one conditional grant counts as present.
// This does not cover custom or broader roles, ancestor grants, effective
// access or deny policies.
import { accessTokenPattern, fail, isObject, isString, parseJson, readBounded, refuse } from "./inventory-evidence.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";
import {
  previewSandboxProject as project,
  previewSandboxProjectNumber as projectNumber,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";

const endpoint = `https://cloudresourcemanager.googleapis.com/v3/projects/${projectNumber}:getIamPolicy`;
const sandboxDomain = `@${project}.iam.gserviceaccount.com`;
const policyLimit = 1024 * 1024;

const policyKeys = new Set(["version", "etag", "bindings", "auditConfigs"]);
const bindingKeys = new Set(["role", "members", "condition"]);
const conditionKeys = new Set(["expression", "title", "description", "location"]);
const rolePattern = /^(?:roles|projects\/[a-z0-9-]+\/roles|organizations\/[0-9]+\/roles)\/[A-Za-z0-9_.]{1,256}$/;
const etagPattern = /^[A-Za-z0-9+/=_-]{1,256}$/;
// Printable ASCII only: a member is an identifier, never free text.
const memberPattern = /^[!-~]{1,2048}$/;
const emailPattern = /^[a-z0-9][a-z0-9._-]*@[a-z0-9][a-z0-9.-]*[a-z0-9]$/;
const deletedPattern = /^deleted:(.+)\?uid=([0-9]{1,30})$/;
const principalAccountPattern = /^principal:\/\/iam\.googleapis\.com\/projects\/(?:-|[a-z0-9-]+)\/serviceAccounts\/(.+)$/;

const hasOnlyKeys = (value, allowed) => Object.keys(value).every((key) => allowed.has(key));

/** The service account email a member names, or undefined for any other principal. */
const accountOf = (member) => {
  const deleted = member.startsWith("deleted:") ? deletedPattern.exec(member) : undefined;
  if (deleted === null) return fail("grants-malformed");
  const live = deleted ? deleted[1] : member;
  const email = live.startsWith("serviceAccount:")
    ? live.slice("serviceAccount:".length)
    : principalAccountPattern.exec(live)?.[1];
  if (email === undefined) return undefined;
  return emailPattern.test(email.toLowerCase()) ? email.toLowerCase() : fail("grants-malformed");
};

const enqueuerRole = "roles/cloudtasks.enqueuer";

/** Fails unless the member is an identifier this module can read. */
const checkMember = (member) => {
  if (!isString(member) || !memberPattern.test(member)) return fail("grants-malformed");
  accountOf(member);
};

const isPrGrant = (member, prefix) => {
  const email = accountOf(member);
  if (email?.endsWith(sandboxDomain) && email.startsWith(prefix)) return true;
  // A prefix this module cannot place in a known form is doubt, not absence.
  if (member.toLowerCase().includes(prefix)) return fail("grants-unrecognized");
  return false;
};

const checkCondition = (condition) => {
  if (
    !isObject(condition) ||
    !hasOnlyKeys(condition, conditionKeys) ||
    !isString(condition.expression) ||
    ["title", "description", "location"].some(
      (key) => condition[key] !== undefined && typeof condition[key] !== "string"
    )
  ) {
    fail("grants-malformed");
  }
};

/**
 * The bindings of a policy whose every part, including every member, is well
 * formed. Fails on any doubt, so a caller never judges a partial policy.
 */
const validBindings = (policy) => {
  if (!isObject(policy) || !hasOnlyKeys(policy, policyKeys)) return fail("grants-malformed");
  if (!isString(policy.etag) || !etagPattern.test(policy.etag)) return fail("grants-malformed");
  const { version = 0, bindings = [] } = policy;
  if (![0, 1, 3].includes(version)) return fail("grants-malformed");
  if (policy.auditConfigs !== undefined && !Array.isArray(policy.auditConfigs)) {
    return fail("grants-malformed");
  }
  if (!Array.isArray(bindings)) return fail("grants-malformed");
  for (const binding of bindings) {
    if (
      !isObject(binding) ||
      !hasOnlyKeys(binding, bindingKeys) ||
      !isString(binding.role) ||
      !rolePattern.test(binding.role) ||
      !Array.isArray(binding.members) ||
      binding.members.length === 0
    ) {
      return fail("grants-malformed");
    }
    if (binding.condition !== undefined) {
      // A conditional binding in a policy below version 3 was cut short.
      if (version !== 3) return fail("grants-malformed");
      checkCondition(binding.condition);
    }
    binding.members.forEach(checkMember);
  }
  return bindings;
};

/** Whether a well-formed policy names any account with the prefix. */
const grantsIn = (policy, prefix) => {
  let found = false;
  // Judge every member after a match: an unplaceable prefix still means doubt.
  for (const binding of validBindings(policy)) {
    for (const member of binding.members) {
      if (isPrGrant(member, prefix)) found = true;
    }
  }
  return found;
};

/** Whether a well-formed policy grants the exact enqueuer role to anyone. */
const enqueuersIn = (policy) => validBindings(policy).some((binding) => binding.role === enqueuerRole);

const readPolicy = async (request, accessToken) => {
  let response;
  try {
    response = await request(endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ options: { requestedPolicyVersion: 3 } }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return fail("grants-unavailable");
  }
  if (!(response instanceof Response) || response.redirected || response.status !== 200) {
    await response?.body?.cancel?.().catch(() => {});
    return fail("grants-unavailable");
  }
  return parseJson(await readBounded(response, policyLimit, "grants-unavailable"), "grants-malformed");
};

/** The canonical environment's grant prefix, or undefined when it is not one. */
const prefixOf = (desired) => {
  const canonical = canonicalDesired(desired);
  const prefix = canonical ? `${canonical.environment_id}-` : undefined;
  if (
    !canonical ||
    canonical.resources.project !== project ||
    canonical.resources.secret_prefix !== prefix ||
    !Object.values(canonical.resources.service_accounts).every(
      (email) => email.startsWith(prefix) && email.endsWith(sandboxDomain)
    )
  ) {
    return undefined;
  }
  return prefix;
};

/** Reads only the fixed sandbox's direct policy. */
const observeSandboxPolicy = async (options, judge) => {
  try {
    const { accessToken, request } = options;
    if (typeof request !== "function" || !isString(accessToken) || !accessTokenPattern.test(accessToken)) {
      return "unknown";
    }
    return judge(await readPolicy(request, accessToken)) ? "present" : "absent";
  } catch {
    return "unknown";
  }
};

// Before any PR exists, an operator needs the same project-wide check.
export const observeSandboxQueueEnqueuers = (options) => observeSandboxPolicy(options, enqueuersIn);

/** Every PR-specific read still requires the canonical environment. */
const observePolicy = async (options, judge) => {
  try {
    const prefix = prefixOf(options.desired);
    if (!prefix) return "unknown";
    return observeSandboxPolicy(options, (policy) => judge(policy, prefix));
  } catch {
    return "unknown";
  }
};

/**
 * Whether the sandbox project's direct allow policy still names any service
 * account of the PR's environment. Never throws and never returns an
 * identifier. Not a statement about effective access.
 * @param {{
 *   desired: ReturnType<typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs").desiredPreviewEnvironment>,
 *   accessToken: string,
 *   request: typeof fetch,
 * }} options
 * @returns {Promise<"absent" | "present" | "unknown">}
 */
export const observeProjectGrants = (options) => observePolicy(options, grantsIn);

/**
 * Whether the sandbox project's direct allow policy grants the exact
 * predefined role `roles/cloudtasks.enqueuer` to any member, conditionally
 * or not. Never throws and never returns an identifier. Not a statement about
 * custom or broader roles, ancestor grants or effective access.
 * @param {Parameters<typeof observeProjectGrants>[0]} options
 * @returns {Promise<"absent" | "present" | "unknown">}
 */
export const observeProjectQueueEnqueuers = (options) => observePolicy(options, enqueuersIn);

// A direct project grant is inherited by every queue. A clean per-queue
// policy cannot exclude a shared runtime with this role on the project.
export async function checkProjectQueueAccess(scope) {
  const grant = await observeProjectQueueEnqueuers(scope);
  if (grant === "absent") return undefined;
  return refuse(grant === "present" ? "project-queue-enqueuer" : "project-queue-unverified");
}
