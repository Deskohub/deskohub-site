// Look for the approved deployment independently of the current branch list.
// A branch can retain older deployments even after the approved one is gone.
import { accessTokenPattern, isObject, isString, parseJson, readBounded } from "./inventory-evidence.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";
import { currentBuildApproval } from "./provider-inventory.mjs";
import { boundedMetadata } from "./provider-discovery.mjs";
import {
  canonicalRef, mintVercelToken, projectId, protectedWorkspaceProject,
  readWorkspaceDeployment, readWorkspaceProject, repositoryId, teamId,
} from "./target.mjs";
import { observeBranchDeployments } from "./vercel-branch-deployments.mjs";

async function approvedDeployment(desired, id, token, request) {
  const response = await readWorkspaceDeployment(id, token, request);
  if (!(response instanceof Response) || response.redirected || ![200, 404].includes(response.status)) {
    await response?.body?.cancel?.().catch(() => {});
    return "unknown";
  }
  const bytes = await readBounded(response, 2 * 1024 * 1024, "deployment-unreadable");
  const body = parseJson(bytes, "deployment-unreadable");
  if (response.status === 404) {
    return isObject(body) && Object.keys(body).length === 1 && isObject(body.error) &&
      body.error.code === "not_found" && isString(body.error.message) && /^deployment not found\.?$/i.test(body.error.message)
      ? "absent" : "unknown";
  }
  const source = body?.gitSource;
  return body?.id === id && body.projectId === projectId && body.ownerId === teamId &&
    body.target === null && !body.customEnvironment && source?.type === "github" &&
    String(source.repoId) === String(repositoryId) && source.ref === desired.branch.head_ref &&
    source.sha === desired.version.head_sha &&
    (source.prId === undefined || source.prId === Number(desired.resources.pr_number))
    ? "present" : "unknown";
}

export async function observeClosedDeployments(options) {
  try {
    const { desired: input, approval, credentials, request } = options;
    const desired = canonicalDesired(input);
    if (!desired || !canonicalRef(desired.branch.head_ref) || typeof request !== "function") return "unknown";
    const row = currentBuildApproval([approval], desired);
    if (!row) return "unknown";
    const { VERCEL_CLIENT_ID, VERCEL_CLIENT_SECRET, VERCEL_INSTALLATION_ID } = credentials;
    const env = { VERCEL_CLIENT_ID, VERCEL_CLIENT_SECRET, VERCEL_INSTALLATION_ID };
    if (!Object.values(env).every((value) => isString(value) && value.trim() === value)) return "unknown";
    const metadata = boundedMetadata(request);
    const accessToken = await mintVercelToken(env, metadata);
    if (!accessTokenPattern.test(accessToken)) return "unknown";
    const projectVerified = async () =>
      protectedWorkspaceProject(await (await readWorkspaceProject(accessToken, metadata)).json());
    if (!await projectVerified()) return "unknown";
    const [approved, branch] = await Promise.all([
      approvedDeployment(desired, row.vercel_deployment_id, accessToken, request),
      observeBranchDeployments({ desired, accessToken, request }),
    ]);
    if (!await projectVerified()) return "unknown";
    if (branch === "present" && ["present", "absent"].includes(approved)) return "present";
    return approved === "absent" && branch === "absent" ? "absent" : "unknown";
  } catch {
    return "unknown";
  }
}
