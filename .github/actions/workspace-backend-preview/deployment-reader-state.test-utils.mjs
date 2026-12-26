import { createHash } from "node:crypto";
import { accessToken, desiredFor, project, projectNumber, sandbox } from "./secret-container.test-utils.mjs";

// A synthetic stage holding one deployment's reader grant rows. Logical IDs,
// names and members are spelled out as the per-PR stack declares them,
// independent of the shared helpers. Nothing here reaches Google.
export const stack = "DeskohubWorkspacePreviewRecord";
export const sampleDeploymentId = "dpl_syntheticReader17";
export const siblingDeploymentId = "dpl_syntheticSibling17";

export const deploymentNames = (desired, deploymentId, parent = projectNumber) => {
  const hash = createHash("sha256").update(deploymentId).digest("hex");
  const key = hash.slice(0, 40);
  const secretId = `${desired.environment_id}-runtime-${hash}`;
  return {
    secretId,
    name: `projects/${parent}/secrets/${secretId}`,
    principal: `principal://iam.googleapis.com/projects/${projectNumber}/locations/global/workloadIdentityPools/workspace-vercel-deployments/subject/${deploymentId}`,
    logicalIds: { api: `PreviewRecordApi${key}`, worker: `PreviewRecordWorker${key}`, frontend: `PreviewRecordFrontend${key}` },
  };
};

export const readersOf = (phase) => ({ empty: [], services: ["api", "worker"], frontend: ["api", "worker", "frontend"] })[phase];

const grantFor = (desired, names, reader, name = names.name) => ({
  kind: "secretmanager.secret",
  name,
  role: "roles/secretmanager.secretAccessor",
  member: reader === "frontend" ? names.principal : `serviceAccount:${desired.resources.service_accounts[reader]}`,
});

/** The Alchemy row the per-PR stack writes for one reader grant. */
export const readerRow = (desired, names, reader, downstream, name) => ({
  kind: "resource",
  resourceType: "GCP.IAM.Member",
  fqn: names.logicalIds[reader],
  logicalId: names.logicalIds[reader],
  instanceId: "stub-instance",
  providerVersion: 1,
  status: "created",
  downstream,
  bindings: [],
  props: grantFor(desired, names, reader, name),
  attr: grantFor(desired, names, reader, name),
});

/** Put one deployment's rows for `phase` into `world`, keyed by reader. */
export const deployReaders = (world, desired, deploymentId, phase, parent = projectNumber) => {
  const names = deploymentNames(desired, deploymentId, parent);
  const readers = readersOf(phase);
  const keys = {};
  for (const reader of readers) {
    const downstream = reader !== "frontend" && readers.includes("frontend") ? [names.logicalIds.frontend] : [];
    keys[reader] = `${stack}/${desired.environment_id}/${names.logicalIds[reader]}.json`;
    world.putObject(keys[reader], readerRow(desired, names, reader, downstream));
  }
  return { names, keys };
};

export function readerStateWorld({ pr = 17, deploymentId = sampleDeploymentId, phase = "empty", parent } = {}) {
  const desired = desiredFor(pr);
  const world = sandbox();
  const { names, keys } = deployReaders(world, desired, deploymentId, phase, parent);
  const keyOf = (reader) => `${stack}/${desired.environment_id}/${names.logicalIds[reader]}.json`;
  const lease = `${stack}/${desired.environment_id}/__lease__.json`;
  const rowOf = (reader) => world.objects.get(keys[reader]).body;
  const expected = () =>
    Object.fromEntries(Object.entries(keys).map(([reader, key]) => [names.logicalIds[reader], world.objects.get(key).generation]));
  const putLease = (token = "local", expiresAt = Date.now() + 60_000) => world.putObject(lease, { token, expiresAt });
  return {
    desired, world, names, keys, keyOf, lease, rowOf, expected, putLease, project, projectNumber,
    input: { desired, deploymentId, phase, accessToken, request: world.request },
  };
}
