// Fixed synthetic provider responses, independent of the code that checks them.
import { previewStateKey } from "./preview-state.mjs";

const poolName = "projects/759037106024/locations/global/workloadIdentityPools/workspace-vercel-deployments";

export const googleNotFound = () =>
  Response.json({ error: { code: 404, message: "Requested entity was not found.", status: "NOT_FOUND" } }, { status: 404 });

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
  // Set `pool` or `providers` to `undefined` for Google's own NOT_FOUND.
  const evidence = { pool, provider, providers, calls };
  const respond = (body) => body === undefined ? googleNotFound() : Response.json(body);
  evidence.request = async (input, init) => {
    const url = new URL(input);
    calls.push({ url, init });
    if (url.origin === "https://iam.googleapis.com" && init.method === "GET") {
      if (url.pathname === "/v1/" + poolName) return respond(evidence.pool);
      if (url.pathname === "/v1/" + poolName + "/providers") return respond(evidence.providers);
    }
    return new Response(null, { status: 404 });
  };
  return evidence;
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
