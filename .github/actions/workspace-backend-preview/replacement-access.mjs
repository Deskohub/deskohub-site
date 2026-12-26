// The retiring apply has a PR number and a deployment, not an approved
// branch head. Derive only the resource names needed for this read.
import { previewRecordPlan } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { verifyLiveDeploymentAccess } from "./environment-secret.mjs";

export async function verifyReplacementAccess(input) {
  try {
    const { prNumber, deploymentId, phase, request, accessToken } = input;
    if (phase !== "services" && phase !== "frontend") return false;
    const { resources } = previewRecordPlan(prNumber, [{ deploymentId, phase }]);
    const desired = { resources, environment_id: resources.environment_id };
    return await verifyLiveDeploymentAccess({ desired, request, accessToken }, deploymentId, phase, input);
  } catch {
    return false;
  }
}
