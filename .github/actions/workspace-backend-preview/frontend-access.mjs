// Read-only evidence for the frontend federation pool and for a Vercel
// deployment's direct access to one PR's frontend invoker, plus pure create
// descriptions of the fixed pool and provider for sandbox setup. This module
// writes nothing. It cannot prove inherited IAM or revoke existing tokens.
import { isDeepStrictEqual } from "node:util";
import {
  previewFrontendGrantLogicalId as logicalId,
  previewFrontendPool as pool,
  previewFrontendPrincipal,
  previewFrontendProvider as provider,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { previewDeploymentIdPattern } from "../../../packages/workspace-cloud-run/src/preview-identity.mjs";
import { readMemberRow } from "./iam-member-state.mjs";
import { iamApi, policyEtag, readServiceAccountPolicy } from "./iam-policy.mjs";
import { accessTokenPattern, hasExactKeys, isEmptyRecord, isObject } from "./inventory-evidence.mjs";
import { previewStageReader, previewStateKey, readStableRows } from "./preview-state.mjs";
import { readResource } from "./provider-read.mjs";
import { projectId, teamId } from "./target.mjs";

const owner = "filip-kalny-projects";
const subject = `owner:${owner}:project:deskohub-workspace-site:environment:preview`;
const poolMode = "FEDERATION_ONLY";
const poolPath = /^(projects\/[0-9]+\/locations\/global)\/workloadIdentityPools\/([a-z0-9-]+)$/.exec(pool);
const providerId = provider.startsWith(`${pool}/providers/`) ? provider.slice(pool.length + "/providers/".length) : "";
if (!poolPath || !/^[a-z0-9-]+$/.test(providerId)) throw new Error("Invalid frontend federation constants.");

// The provider's writable configuration: the only copy, deep-frozen so neither
// a creation description nor a caller can change what the verifier expects.
const providerConfiguration = deepFreeze({
  attributeMapping: { "google.subject": "assertion.deployment_id" },
  attributeCondition: [
    `assertion.owner_id=='${teamId}'`,
    `assertion.project_id=='${projectId}'`,
    "assertion.environment=='preview'",
    `assertion.sub=='${subject}'`,
    `assertion.deployment_id.matches('${previewDeploymentIdPattern.source}')`,
  ].join(" && "),
  oidc: {
    issuerUri: `https://oidc.vercel.com/${owner}`,
    allowedAudiences: [`https://vercel.com/${owner}`],
  },
});
const configuredPool = deepFreeze({ name: pool, state: "ACTIVE", mode: poolMode });
const configuredProvider = deepFreeze({ name: provider, state: "ACTIVE", ...providerConfiguration });

function deepFreeze(value) {
  for (const child of Object.values(value)) if (typeof child === "object") deepFreeze(child);
  return Object.freeze(value);
}

const poolFields = "name,state,disabled,mode";
const providerFields =
  "workloadIdentityPoolProviders(name,state,disabled,attributeMapping,attributeCondition,oidc),nextPageToken";

const activeResource = (body, expected) =>
  isDeepStrictEqual(body, expected) || isDeepStrictEqual(body, { ...expected, disabled: false });

/**
 * What Google reports for the fixed frontend federation pool and its
 * providers, for the verifier and for first-time sandbox setup:
 * - `"absent"`: Google's own NOT_FOUND for the pool.
 * - `"empty"`: the exact active federation-only pool, with a complete
 *   provider list (deleted providers included) that names no provider.
 * - `"present"`: the exact pool with exactly today's single provider.
 * - `"unknown"`: anything else, including refused input, a failed or
 *   uncertain read, a soft-deleted or drifted pool or provider, and a
 *   partial listing. Never throws.
 *
 * Takes exactly `{ accessToken, request }` and sends at most two bounded GETs.
 */
export async function observePreviewFrontendFederation(options) {
  try {
    if (!isObject(options) || !hasExactKeys(options, ["accessToken", "request"])) return "unknown";
    const { accessToken, request } = options;
    if (typeof accessToken !== "string" || !accessTokenPattern.test(accessToken) ||
        typeof request !== "function") return "unknown";
    const get = (path) => readResource(request, accessToken, `${iamApi}/${pool}${path}`, {
      reason: "frontend-federation-unreadable",
    });
    const identityPool = await get(`?fields=${poolFields}`);
    if (identityPool === undefined) return "absent";
    if (!activeResource(identityPool, configuredPool)) return "unknown";

    // Subjects are pool-wide. A second provider could map another issuer to
    // the same subject. Require a complete listing, soft-deleted providers
    // included; Google omits an empty provider list.
    const list = await get(`/providers?showDeleted=true&pageSize=2&fields=${providerFields}`);
    if (!isObject(list)) return "unknown";
    if (isEmptyRecord(list)) return "empty";
    if (!hasExactKeys(list, ["workloadIdentityPoolProviders"])) return "unknown";
    const providers = list.workloadIdentityPoolProviders;
    if (!Array.isArray(providers)) return "unknown";
    if (providers.length === 0) return "empty";
    // The full OIDC block keeps an uploaded JWKS from standing in for the
    // issuer's published keys.
    return providers.length === 1 && activeResource(providers[0], configuredProvider) ? "present" : "unknown";
  } catch {
    return "unknown";
  }
}

export async function verifyPreviewFrontendFederation(options) {
  try {
    const reader = previewStageReader(options);
    if (!reader) return false;
    const { accessToken, request } = reader;
    return (await observePreviewFrontendFederation({ accessToken, request })) === "present";
  } catch {
    return false;
  }
}

/** Google IAM's create request for the fixed frontend pool. A fresh object each call. */
export const previewFrontendPoolCreation = () => ({
  url: `${iamApi}/${poolPath[1]}/workloadIdentityPools?${new URLSearchParams({ workloadIdentityPoolId: poolPath[2] })}`,
  body: { mode: poolMode },
});

/** Google IAM's create request for the pool's sole provider. A fresh object each call. */
export const previewFrontendProviderCreation = () => ({
  url: `${iamApi}/${pool}/providers?${new URLSearchParams({ workloadIdentityPoolProviderId: providerId })}`,
  body: structuredClone(providerConfiguration),
});

// Reuse binds the current approval. Updates inspect the *serving* deployment
// until its grant and service revisions have both been replaced.
export async function readPreviewFrontendAccess(options) {
  try {
    const reader = previewStageReader(options);
    if (!reader) return undefined;
    const { desired, request, accessToken } = reader;
    const { project, service_accounts } = desired.resources;
    const email = service_accounts["frontend-invoker"];
    const member = previewFrontendPrincipal(options.deploymentId);
    const role = "roles/iam.workloadIdentityUser";
    const grant = { kind: "iam.serviceAccount", name: `projects/${project}/serviceAccounts/${email}`, role, member };
    const key = previewStateKey(desired.environment_id, logicalId);
    const reason = "frontend-access-unverified";
    const rows = await readStableRows(reader, [{ key, logicalId, grant }], async (item) => {
      const row = await readMemberRow(reader, item);
      if (!row.identity) return row;
      const policy = await readServiceAccountPolicy(request, accessToken, email, reason);
      const etag = policyEtag(policy.etag, reason);
      const { version, ...rules } = policy;
      if ((version !== undefined && version !== 1 && version !== 3) ||
          !isDeepStrictEqual(rules, { etag, bindings: [{ role, members: [member] }] })) {
        return { key, identity: undefined };
      }
      return { key, identity: { generation: row.identity.generation, etag } };
    }, ([identity]) => identity !== undefined);
    return rows?.[0];
  } catch {
    return undefined;
  }
}
