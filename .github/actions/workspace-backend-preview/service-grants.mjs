// Read-only evidence for one PR's three direct Cloud Run invoker grants.
//
// `readPreviewServiceGrants` reads the per-PR stage's `GCP.IAM.Member` rows
// that packages/workspace-infrastructure/src/preview/preview-environment-services.ts
// declares as `${serviceLogicalId}Invoker`: on each of the PR's own services,
// `roles/run.invoker` for exactly that role's own invoker account. Each row
// must be settled, top-level, unadopted, unbound and hold exactly that grant
// as both props and attributes.
//
// Under the same stage lease and generation pins, it reads each service's
// live direct policy from Cloud Run v2 with requested policy version 3, so
// conditional bindings are visible. That policy must hold exactly the one
// unconditional binding of that one member: no other role, member, condition,
// key or duplicate, and a canonical etag. Inherited project grants are out of
// scope.
//
// It sends only bounded GETs through the injected transport and never
// writes. It returns `undefined` on any doubt, and no provider message or
// payload leaves it.
import { isDeepStrictEqual } from "node:util";
import { previewServiceAccounts, previewServiceInvokerLogicalIds } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { previewServiceRoles } from "./cloud-run-inventory.mjs";
import { readMemberRow } from "./iam-member-state.mjs";
import { policyEtag } from "./iam-policy.mjs";
import { fail, hasExactKeys, isObject } from "./inventory-evidence.mjs";
import { previewStageReader, previewStateKey, readStableRows } from "./preview-state.mjs";
import { readResource } from "./provider-read.mjs";

const runApi = "https://run.googleapis.com/v2";
const role = "roles/run.invoker";
const reason = "service-grant-unverified";
const optionKeys = ["desired", "accessToken", "request"];

/** The invoker grant the stack declares on one role's service. */
const serviceGrant = (desired, serviceRole) => {
  const { project, region, services, service_accounts } = desired.resources;
  return {
    serviceRole,
    logicalId: previewServiceInvokerLogicalIds[serviceRole],
    grant: {
      kind: "run.service",
      name: `projects/${project}/locations/${region}/services/${services[serviceRole]}`,
      role,
      member: `serviceAccount:${service_accounts[previewServiceAccounts[serviceRole].invoker]}`,
    },
  };
};

// Version 1 and 3 are the only spellings of an unconditional policy.
const policyVersions = new Set([undefined, 1, 3]);

const readServicePolicy = async ({ request, accessToken }, { name, member }) => {
  const policy = await readResource(
    request, accessToken, `${runApi}/${name}:getIamPolicy?options.requestedPolicyVersion=3`, { reason }
  );
  if (policy === undefined) return fail(reason);
  const { version, ...rules } = policy;
  const etag = policyEtag(policy.etag, reason);
  if (!policyVersions.has(version) || !isDeepStrictEqual(rules, { etag, bindings: [{ role, members: [member] }] })) {
    return fail(reason);
  }
  return etag;
};

// During a first deploy the stage is busy. Before trusting Vercel, verify
// the same direct invokers against the provider's recorded policy etags.
// Settled confirmation still requires readPreviewServiceGrants below.
export const verifyLiveServiceGrants = async (options, policies) => {
  try {
    const reader = previewStageReader(options);
    if (!reader) return false;
    const matches = await Promise.all(previewServiceRoles.map(async (role) => {
      const { logicalId, grant } = serviceGrant(reader.desired, role);
      return await readServicePolicy(reader, grant) === policies[logicalId];
    }));
    return matches.every(Boolean);
  } catch {
    return false;
  }
};

const readGrants = async (reader) => {
  const { desired } = reader;
  const rows = previewServiceRoles.map((serviceRole) => {
    const row = serviceGrant(desired, serviceRole);
    return { ...row, key: previewStateKey(desired.environment_id, row.logicalId) };
  });
  if (new Set(rows.map(({ key }) => key)).size !== rows.length) return fail("contract-invalid");

  const identities = await readStableRows(reader, rows, async (item) => {
    const row = await readMemberRow(reader, item);
    if (!row.identity) return row;
    const etag = await readServicePolicy(reader, item.grant);
    return { key: item.key, identity: { generation: row.identity.generation, etag } };
  }, (values) => values.every(Boolean));
  if (!identities) return undefined;
  return {
    generations: Object.fromEntries(rows.map(({ logicalId }, index) => [logicalId, identities[index].generation])),
    policies: Object.fromEntries(rows.map(({ serviceRole }, index) => [serviceRole, identities[index].etag])),
  };
};

/**
 * Reads the PR's three service invoker grants and their live direct
 * policies. Returns `generations`, a plain object from each row's logical ID
 * to its GCS generation, and `policies`, a plain object from each service
 * role to its live policy etag. Returns `undefined` on any doubt: input
 * other than exactly these options, a busy or migrated lease, a row that is
 * missing, unsettled, adopted, bound or not exactly the declared grant, a
 * policy that is absent, unreadable or not exactly that grant, or state that
 * moved during the reads. Never throws.
 * @param {{
 *   desired: ReturnType<typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs").desiredPreviewEnvironment>,
 *   accessToken: string,
 *   request: typeof fetch,
 *   now?: () => number,
 * }} options
 * @returns {Promise<{ generations: Record<string, string>, policies: Record<string, string> } | undefined>}
 */
export const readPreviewServiceGrants = async (options) => {
  try {
    if (!isObject(options) ||
        !(hasExactKeys(options, optionKeys) || hasExactKeys(options, [...optionKeys, "now"])) ||
        (Object.hasOwn(options, "now") && typeof options.now !== "function")) return undefined;
    const reader = previewStageReader(options);
    if (!reader) return undefined;
    return await readGrants(reader);
  } catch {
    return undefined;
  }
};
