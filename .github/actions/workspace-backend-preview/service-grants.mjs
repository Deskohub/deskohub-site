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
// `readClosedApiGrants` and `verifyLiveClosedApiGrants` check the same
// workers for a stage whose API is closed to its invoker: the API's invoker
// row must be absent and its direct policy must hold no binding at all.
//
// It sends only bounded GETs through the injected transport and never
// writes. It returns `undefined` on any doubt, and no provider message or
// payload leaves it.
import { isDeepStrictEqual } from "node:util";
import { previewServiceGrantProps, previewServiceInvokerLogicalIds } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { previewServiceRoles } from "./cloud-run-inventory.mjs";
import { readMemberRow } from "./iam-member-state.mjs";
import { policyEtag } from "./iam-policy.mjs";
import { fail, hasExactKeys, isObject } from "./inventory-evidence.mjs";
import { listGeneration, previewStageReader, previewStateKey, readStableRows } from "./preview-state.mjs";
import { readResource } from "./provider-read.mjs";

const runApi = "https://run.googleapis.com/v2";
const role = "roles/run.invoker";
const reason = "service-grant-unverified";
const optionKeys = ["desired", "accessToken", "request"];

/** The invoker grant the stack declares on one role's service. */
const serviceGrant = (desired, serviceRole) => ({
  serviceRole,
  logicalId: previewServiceInvokerLogicalIds[serviceRole],
  grant: previewServiceGrantProps(desired.resources, serviceRole),
});

// Version 1 and 3 are the only spellings of an unconditional policy.
const policyVersions = new Set([undefined, 1, 3]);

/**
 * Each service role's grant and the direct policy its service must hold:
 * exactly that grant, or, for the API of a closed stage, no binding at all.
 */
const serviceGrants = (desired, closedApi) => previewServiceRoles.map((serviceRole) => {
  const row = serviceGrant(desired, serviceRole);
  const closed = closedApi && serviceRole === "api";
  const bindings = closed ? [] : [{ role, members: [row.grant.member] }];
  return { ...row, closed, bindings, key: previewStateKey(desired.environment_id, row.logicalId) };
});

// The URL comes only from the canonical stage; callers never name it.
// Google omits an empty `bindings`, so accept that or an explicit empty list.
const readServicePolicy = async ({ request, accessToken }, { grant, bindings }) => {
  const policy = await readResource(
    request, accessToken, `${runApi}/${grant.name}:getIamPolicy?options.requestedPolicyVersion=3`, { reason }
  );
  if (policy === undefined) return fail(reason);
  return exactPolicyEtag(policy, bindings);
};

/**
 * The etag of a service's direct policy that holds exactly `bindings`,
 * unconditional, or fails. An empty list also matches Google's omitted
 * `bindings`.
 */
export const exactPolicyEtag = (policy, bindings) => {
  if (!isObject(policy)) return fail(reason);
  const { version, ...rules } = policy;
  const etag = policyEtag(policy.etag, reason);
  const spellings = bindings.length === 0 ? [{ etag }, { etag, bindings }] : [{ etag, bindings }];
  if (!policyVersions.has(version) || !spellings.some((spelling) => isDeepStrictEqual(rules, spelling))) {
    return fail(reason);
  }
  return etag;
};

const hasReaderKeys = (options) =>
  isObject(options) &&
  (hasExactKeys(options, optionKeys) || hasExactKeys(options, [...optionKeys, "now"])) &&
  (!Object.hasOwn(options, "now") || typeof options.now === "function");

const matchesLivePolicies = async (reader, policies, closedApi) => {
  if (!isObject(policies)) return false;
  const matches = await Promise.all(serviceGrants(reader.desired, closedApi).map(async (item) => {
    const etag = await readServicePolicy(reader, item);
    return Object.hasOwn(policies, item.logicalId) && etag === policies[item.logicalId];
  }));
  return matches.every(Boolean);
};

// During a first deploy the stage is busy. Before trusting Vercel, verify
// the same direct invokers against the provider's recorded policy etags.
// Settled confirmation still requires readPreviewServiceGrants below.
export const verifyLiveServiceGrants = async (options, policies) => {
  try {
    const reader = previewStageReader(options);
    if (!reader) return false;
    return await matchesLivePolicies(reader, policies, false);
  } catch {
    return false;
  }
};

/**
 * Like verifyLiveServiceGrants, for a stage whose API is closed: both
 * workers' direct policies hold exactly their invoker grant and the API's
 * direct policy holds no binding. Each live etag must equal `policies` at the
 * three invoker logical IDs, the API's included. Reads no stage state, so it
 * runs under the caller's own lease. Returns false on any doubt, including
 * input other than exactly the reader options. Never throws.
 * @param {{
 *   desired: ReturnType<typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs").desiredPreviewEnvironment>,
 *   accessToken: string,
 *   request: typeof fetch,
 *   now?: () => number,
 * }} options
 * @param {Record<string, string>} policies
 * @returns {Promise<boolean>}
 */
export const verifyLiveClosedApiGrants = async (options, policies) => {
  try {
    if (!hasReaderKeys(options)) return false;
    const reader = previewStageReader(options);
    if (!reader) return false;
    return await matchesLivePolicies(reader, policies, true);
  } catch {
    return false;
  }
};

// A closed API keeps no invoker row: pin its absence by key, under the same
// lease and listing checks, and its empty policy alongside.
const readServiceGrantRow = async (reader, item) => {
  if (item.closed) {
    const { bucket } = reader.desired.resources.state;
    if (await listGeneration(reader.request, reader.accessToken, bucket, item.key) !== undefined) {
      return fail(reason);
    }
    return { key: item.key, identity: { generation: undefined, etag: await readServicePolicy(reader, item) } };
  }
  const row = await readMemberRow(reader, item);
  if (!row.identity) return row;
  const etag = await readServicePolicy(reader, item);
  return { key: item.key, identity: { generation: row.identity.generation, etag } };
};

const readGrants = async (reader, closedApi) => {
  const rows = serviceGrants(reader.desired, closedApi);
  if (new Set(rows.map(({ key }) => key)).size !== rows.length) return fail("contract-invalid");

  const identities = await readStableRows(
    reader, rows, (item) => readServiceGrantRow(reader, item), (values) => values.every(Boolean)
  );
  if (!identities) return undefined;
  return {
    generations: Object.fromEntries(rows.flatMap(({ logicalId, closed }, index) =>
      closed ? [] : [[logicalId, identities[index].generation]])),
    policies: Object.fromEntries(rows.map(({ serviceRole }, index) => [serviceRole, identities[index].etag])),
  };
};

const readServiceGrants = async (options, closedApi) => {
  try {
    if (!hasReaderKeys(options)) return undefined;
    const reader = previewStageReader(options);
    if (!reader) return undefined;
    return await readGrants(reader, closedApi);
  } catch {
    return undefined;
  }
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
export const readPreviewServiceGrants = (options) => readServiceGrants(options, false);

/**
 * Like readPreviewServiceGrants, for a stage whose API is closed: both
 * workers' invoker rows and direct policies as there, while the API's
 * invoker row is absent at both sightings and its direct policy holds no
 * binding. `generations` names only the two worker rows; `policies` still
 * names all three service roles, the API's empty policy included. Returns
 * `undefined` on any doubt, including an API row or binding that appears
 * during the reads. Never throws.
 * @param {Parameters<typeof readPreviewServiceGrants>[0]} options
 * @returns {Promise<{ generations: Record<string, string>, policies: Record<string, string> } | undefined>}
 */
export const readClosedApiGrants = (options) => readServiceGrants(options, true);
