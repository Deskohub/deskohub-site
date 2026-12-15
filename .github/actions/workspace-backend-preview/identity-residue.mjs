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
import { isObject, isString } from "./inventory-evidence.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";
import { sandboxMetadata } from "./sandbox-metadata.mjs";
import {
  previewSandboxProject as project,
  previewSandboxProjectNumber as projectNumber,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";

/** The fixed list endpoints, without a query; the helper adds paging. */
export const identityResidueLists = Object.freeze({
  accounts: Object.freeze({
    url: `https://iam.googleapis.com/v1/projects/${project}/serviceAccounts`,
    collection: "accounts",
    fields: "name,email,projectId",
  }),
  secrets: Object.freeze({
    url: `https://secretmanager.googleapis.com/v1/projects/${project}/secrets`,
    collection: "secrets",
    fields: "name",
  }),
});

class Doubt extends Error {}
const doubt = () => {
  throw new Doubt();
};

// An account ID is 6–30 characters; the domain is any listed account's own.
const accountEmailPattern = /^([a-z0-9][a-z0-9-]{4,62}[a-z0-9])@([a-z0-9][a-z0-9.-]*[a-z0-9])$/;
const sandboxDomain = `${project}.iam.gserviceaccount.com`;
const secretNamePattern = /^projects\/([a-z0-9-]+)\/secrets\/([A-Za-z0-9_-]{1,255})$/;

/** The account ID when the item is a well-formed sandbox-listed account. */
const accountIdOf = (item) => {
  if (!isString(item.email) || item.projectId !== project) return doubt();
  if (item.name !== `projects/${project}/serviceAccounts/${item.email}`) return doubt();
  const match = accountEmailPattern.exec(item.email);
  if (!match) return doubt();
  // Google-managed default accounts live in another domain; they are never
  // a preview's own, but they are still unique items of this listing.
  return { key: item.email, id: match[2] === sandboxDomain ? match[1] : undefined };
};

const secretIdOf = (item) => {
  const match = isString(item.name) ? secretNamePattern.exec(item.name) : null;
  if (!match || (match[1] !== project && match[1] !== projectNumber)) return doubt();
  return { key: match[2], id: match[2] };
};

const residueOf = async ({ list, identify, prefix, accessToken, request }) => {
  try {
    const seen = new Set();
    let found = false;
    for await (const item of sandboxMetadata({ request, accessToken, ...list })) {
      if (!isObject(item)) return "unknown";
      const { key, id } = identify(item);
      if (seen.has(key)) return "unknown";
      seen.add(key);
      // Keep reading after a match: a malformed later page still means doubt.
      if (id?.startsWith(prefix)) found = true;
    }
    return found ? "present" : "absent";
  } catch {
    return "unknown";
  }
};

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
  const [accounts, secrets] = await Promise.all([
    residueOf({ list: identityResidueLists.accounts, identify: accountIdOf, prefix, accessToken, request }),
    residueOf({ list: identityResidueLists.secrets, identify: secretIdOf, prefix, accessToken, request }),
  ]);
  return { accounts, secrets };
};
