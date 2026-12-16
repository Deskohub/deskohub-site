import {
  type PreviewRole,
  previewDatabaseEndpoint,
} from "@deskohub/workspace-cloud-run/preview-generation";
import { previewProofIdentity } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { Redacted } from "effect";

export const runtimeFor = (prNumber: number, role: PreviewRole = "api") => {
  const url = `postgresql://synthetic:synthetic@ep-synthetic-proof-${prNumber}.eu-central-1.aws.neon.tech/neondb?sslmode=require`;
  const databaseEndpoint = previewDatabaseEndpoint(url);
  if (!databaseEndpoint) throw new Error("Missing test endpoint");
  const expected = {
    prNumber,
    headRef: `test/pr-${prNumber}`,
    commitSha: "a".repeat(40),
    deploymentId: `dpl_Synthetic${prNumber}`,
    neonBranchId: `br-synthetic-${prNumber}`,
    databaseEndpoint,
  };
  const identity = previewProofIdentity(expected);
  if (!identity) throw new Error("Missing test identity");
  const { desired, workerOrigin } = identity;
  const service = desired.resources.services[role];
  const env = {
    K_SERVICE: service,
    K_REVISION: `${service}-${desired.version.revision_tag}`,
    WORKSPACE_SERVICE_ROLE: role,
    WORKSPACE_DEPLOYMENT_STAGE: "preview",
    WORKSPACE_PREVIEW_COMMIT_SHA: expected.commitSha,
    WORKSPACE_PREVIEW_DEPLOYMENT_ID: expected.deploymentId,
    WORKSPACE_PREVIEW_BRANCH_TAG: desired.branch.backend_branch_tag,
    WORKSPACE_PREVIEW_NEON_BRANCH_ID: expected.neonBranchId,
    WORKSPACE_PREVIEW_DATABASE_ENDPOINT: databaseEndpoint,
    WORKSPACE_PREVIEW_WORKER_ORIGIN: workerOrigin,
    WORKSPACE_TASKS_AUDIENCE: "https://ignored.example.test",
    WORKSPACE_AUTOMATION_TASKS_QUEUE_ID: "ignored",
  };
  return {
    input: { role, expected, env, databaseUrl: Redacted.make(url) },
    resources: desired.resources,
    generation: identity.generation,
    workerOrigin,
  };
};
