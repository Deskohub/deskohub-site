// Fixed synthetic provider responses, independent of the code that checks them.
import { previewStateKey } from "./preview-state.mjs";

const poolName = "projects/759037106024/locations/global/workloadIdentityPools/workspace-vercel-deployments";

export const frontendFederation = () => {
  const pool = { name: poolName, state: "ACTIVE", mode: "FEDERATION_ONLY" };
  const provider = {
    name: poolName + "/providers/vercel",
    state: "ACTIVE",
    attributeMapping: { "google.subject": "assertion.deployment_id" },
    attributeCondition:
      "assertion.owner_id=='team_MgMQ4MEWijWnYa1R48C2JU5e' && " +
      "assertion.project_id=='prj_7FliQBcbBiBwGaO2JLrigicnXCRd' && " +
      "assertion.environment=='preview' && " +
      "assertion.sub=='owner:filip-kalny-projects:project:deskohub-workspace-site:environment:preview' && " +
      "assertion.deployment_id.matches('^dpl_[A-Za-z0-9]{1,64}$')",
    oidc: {
      issuerUri: "https://oidc.vercel.com/filip-kalny-projects",
      allowedAudiences: ["https://vercel.com/filip-kalny-projects"],
    },
  };
  const providers = { workloadIdentityPoolProviders: [provider] };
  const calls = [];
  const request = async (input, init) => {
    const url = new URL(input);
    calls.push({ url, init });
    if (url.origin === "https://iam.googleapis.com" && init.method === "GET") {
      if (url.pathname === "/v1/" + poolName) return Response.json(pool);
      if (url.pathname === "/v1/" + poolName + "/providers") return Response.json(providers);
    }
    return new Response(null, { status: 404 });
  };
  return { pool, provider, providers, calls, request };
};

export const deployFrontendGrant = (sandbox, desired, deploymentId) => {
  const email = desired.resources.service_accounts["frontend-invoker"];
  const member = `principal://iam.googleapis.com/${poolName}/subject/${deploymentId}`;
  const name = `projects/deskohub-workspace-sandbox/serviceAccounts/${email}`;
  const role = "roles/iam.workloadIdentityUser";
  const props = { kind: "iam.serviceAccount", name, role, member };
  const logicalId = "PreviewEnvironmentFrontendWorkloadIdentity";
  const key = previewStateKey(desired.environment_id, logicalId);
  const row = {
    kind: "resource", resourceType: "GCP.IAM.Member", logicalId, fqn: logicalId,
    status: "created", bindings: [], props, attr: { ...props },
  };
  const policy = { etag: "AQIDBA==", bindings: [{ role, members: [member] }] };
  sandbox.putObject(key, row);
  sandbox.invokerPolicies.set(email, policy);
  return { row, key, policy, email, member };
};
