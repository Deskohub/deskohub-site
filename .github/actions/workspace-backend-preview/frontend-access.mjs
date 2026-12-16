// Read-only evidence for a Vercel deployment's direct access to one PR's
// frontend invoker. This cannot prove inherited IAM or revoke existing tokens.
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
import { hasExactKeys, isObject } from "./inventory-evidence.mjs";
import { previewStageReader, previewStateKey, readStableRows } from "./preview-state.mjs";
import { readResource } from "./provider-read.mjs";
import { projectId, teamId } from "./target.mjs";

const owner = "filip-kalny-projects";
const subject = `owner:${owner}:project:deskohub-workspace-site:environment:preview`;
const attributeCondition = [
  `assertion.owner_id=='${teamId}'`,
  `assertion.project_id=='${projectId}'`,
  "assertion.environment=='preview'",
  `assertion.sub=='${subject}'`,
  `assertion.deployment_id.matches('${previewDeploymentIdPattern.source}')`,
].join(" && ");
const configuredProvider = {
  name: provider,
  state: "ACTIVE",
  attributeMapping: { "google.subject": "assertion.deployment_id" },
  attributeCondition,
  oidc: {
    issuerUri: `https://oidc.vercel.com/${owner}`,
    allowedAudiences: [`https://vercel.com/${owner}`],
  },
};

const activeResource = (body, expected) =>
  isDeepStrictEqual(body, expected) || isDeepStrictEqual(body, { ...expected, disabled: false });

// Subjects are pool-wide. A second provider could map another issuer to the
// same subject. Require a complete one-provider list and the full OIDC block
// so an uploaded JWKS cannot stand in for the issuer's published keys.
export async function verifyPreviewFrontendFederation(options) {
  try {
    const reader = previewStageReader(options);
    if (!reader) return false;
    const get = (path) => readResource(reader.request, reader.accessToken, `${iamApi}/${pool}${path}`, {
      reason: "frontend-federation-unreadable",
    });
    const identityPool = await get("?fields=name,state,disabled,mode");
    if (!activeResource(identityPool, { name: pool, state: "ACTIVE", mode: "FEDERATION_ONLY" })) return false;

    const fields = "workloadIdentityPoolProviders(name,state,disabled,attributeMapping,attributeCondition,oidc),nextPageToken";
    const list = await get(`/providers?showDeleted=true&pageSize=2&fields=${fields}`);
    if (!isObject(list) || !hasExactKeys(list, ["workloadIdentityPoolProviders"])) return false;
    const providers = list.workloadIdentityPoolProviders;
    return Array.isArray(providers) && providers.length === 1 && activeResource(providers[0], configuredProvider);
  } catch {
    return false;
  }
}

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
