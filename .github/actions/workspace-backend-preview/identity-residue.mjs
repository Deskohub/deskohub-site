// Read-only identity residue check for a closed Workspace preview.
//
// `observeIdentityResidue` answers whether any IAM service account or Secret
// Manager secret of one PR's environment is still left in the fixed sandbox
// project after closure. It lists both collections by metadata only through
// `sandboxMetadata`: no secret value, version or key is ever requested, and
// nothing is deleted, written or claimed.
//
// A resource is the PR's residue when its ID starts with the PR's own prefix,
// `<environment ID>-`. The delimiter keeps PR 1 from matching PR 12, and any
// same-prefix resource counts, not only the canonical names, because an
// unexpected account or secret of this PR is still residue.
//
// Per collection it reports `absent` only when every listed item is well
// formed, in the sandbox, unique, and none has the prefix; `present` when at
// least one does; `unknown` on any doubt. No identifier, provider message or
// count ever leaves this module.
import { fail, isString } from "./inventory-evidence.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";
import { sandboxMetadata } from "./sandbox-metadata.mjs";
import {
  previewDeploymentSecret, previewEnvironmentSecretId,
  previewSandboxProject as project,
  sandboxSecretIdFromName,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";

// An account ID is 6–30 characters; the domain is any listed account's own.
const accountEmailPattern = /^([a-z0-9][a-z0-9-]{4,62}[a-z0-9])@([a-z0-9][a-z0-9.-]*[a-z0-9])$/;
const sandboxDomain = `${project}.iam.gserviceaccount.com`;

/** The account ID when the item is a well-formed sandbox-listed account. */
const accountIdOf = (item) => {
  if (!isString(item.email) || item.projectId !== project) return fail("identity-malformed");
  if (item.name !== `projects/${project}/serviceAccounts/${item.email}`) return fail("identity-malformed");
  const match = accountEmailPattern.exec(item.email);
  if (!match) return fail("identity-malformed");
  // Google-managed default accounts live in another domain; they are never
  // a preview's own, but they are still unique items of this listing.
  return { key: item.email, id: match[2] === sandboxDomain ? match[1] : undefined };
};

const secretIdOf = (item) => {
  const id = sandboxSecretIdFromName(item.name);
  if (!id) return fail("identity-malformed");
  return { key: id, id };
};

const identities = async ({ collection, identify, prefix, accessToken, request }) => {
  try {
    const seen = new Set();
    const found = new Set();
    for await (const item of sandboxMetadata({ request, accessToken, collection })) {
      const { key, id } = identify(item);
      if (seen.has(key)) return undefined;
      seen.add(key);
      // Keep reading after a match: a malformed later page still means doubt.
      if (id?.startsWith(prefix)) found.add(key);
    }
    return found;
  } catch {
    return undefined;
  }
};

const listed = ({ desired, accessToken, request }) => {
  const prefix = desired.resources.secret_prefix;
  const scope = { prefix, accessToken, request };
  return Promise.all([
    identities({ ...scope, collection: "accounts", identify: accountIdOf }),
    identities({ ...scope, collection: "secrets", identify: secretIdOf }),
  ]);
};

const residue = (items) => items ? (items.size ? "present" : "absent") : "unknown";

/**
 * Whether the PR's service accounts and secrets are still in the sandbox.
 * Never throws and never returns an identifier.
 * @param {{
 *   desired: ReturnType<typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs").desiredPreviewEnvironment>,
 *   accessToken: string,
 *   request: typeof fetch,
 * }} options
 * @returns {Promise<{ accounts: "absent" | "present" | "unknown", secrets: "absent" | "present" | "unknown" }>}
 */
export const observeIdentityResidue = async ({ desired, accessToken, request }) => {
  const canonical = canonicalDesired(desired);
  const prefix = canonical?.resources.secret_prefix;
  if (
    !canonical ||
    canonical.resources.project !== project ||
    prefix !== `${canonical.environment_id}-` ||
    typeof request !== "function"
  ) {
    return { accounts: "unknown", secrets: "unknown" };
  }
  const [accounts, secrets] = await listed({ desired: canonical, accessToken, request });
  return { accounts: residue(accounts), secrets: residue(secrets) };
};

// Both containers live in the PR's environment stack across deployments.
export const foundationSecretIds = ({ environment_id }) => [
  previewEnvironmentSecretId(environment_id, "database"),
  previewEnvironmentSecretId(environment_id, "settings"),
];

// A point read can show each expected resource but cannot exclude a leftover
// one. Match the entire set of PR-owned names, including unexpected suffixes.
export const verifyFoundationIdentities = async ({ desired, accessToken, request }, recordDeployment) => {
  const canonical = canonicalDesired(desired);
  if (!canonical) return false;
  const expected = foundationSecretIds(canonical);
  // Only an installed deployment also has a runtime record container.
  if (recordDeployment !== undefined) {
    try {
      expected.push(previewDeploymentSecret(canonical.environment_id, recordDeployment).secretId);
    } catch {
      return false;
    }
  }
  return verifyRemainingIdentities(
    { desired: canonical, accessToken, request },
    Object.values(canonical.resources.service_accounts),
    expected
  );
};

// During teardown only part of the foundation remains. The caller names
// every account email and secret ID that may still exist; any other
// PR-owned account or secret, and any missing one, is doubt.
export const verifyRemainingIdentities = async ({ desired, accessToken, request }, emails, secretIds) => {
  const canonical = canonicalDesired(desired);
  if (!canonical || typeof request !== "function") return false;
  const [accounts, secrets] = await listed({ desired: canonical, accessToken, request });
  const same = (found, expected) => found?.size === new Set(expected).size && expected.every((name) => found.has(name));
  return same(accounts, emails) && same(secrets, secretIds);
};
