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

const notFound = (body) =>
  isObject(body) && Object.keys(body).length === 1 && isObject(body.error) && Object.keys(body.error).length === 2 &&
  body.error.code === "not_found" && isString(body.error.message) && /^deployment not found\.?$/i.test(body.error.message);

/**
 * One bounded point read of a Workspace deployment by ID: `absent` only for
 * Vercel's deployment-specific not-found reply, `present` with the parsed
 * body for a 200 object, otherwise `undefined`. Throws on an unreadable body.
 */
export async function readDeploymentRecord(id, token, request) {
  let requested;
  const response = await readWorkspaceDeployment(id, token, (url, init) => {
    requested = String(url);
    return request(url, init);
  });
  if (!(response instanceof Response) || response.redirected || (response.url && response.url !== requested) ||
      ![200, 404].includes(response.status)) {
    await response?.body?.cancel?.().catch(() => {});
    return undefined;
  }
  const bytes = await readBounded(response, 2 * 1024 * 1024, "deployment-unreadable");
  const body = parseJson(bytes, "deployment-unreadable");
  if (response.status === 404) return notFound(body) ? { state: "absent" } : undefined;
  return isObject(body) ? { state: "present", body } : undefined;
}

async function approvedDeployment(desired, id, token, request) {
  const record = await readDeploymentRecord(id, token, request);
  if (!record) return "unknown";
  if (record.state === "absent") return "absent";
  const { body } = record;
  const source = body?.gitSource;
  return body?.id === id && body.projectId === projectId && body.ownerId === teamId &&
    body.target === null && !body.customEnvironment && source?.type === "github" &&
    String(source.repoId) === String(repositoryId) && source.ref === desired.branch.head_ref &&
    source.sha === desired.version.head_sha &&
    (source.prId === undefined || source.prId === Number(desired.resources.pr_number))
    ? "present" : "unknown";
}

// The app credential is read-only. Never pass it to a removal request.
export async function deploymentMetadataToken(credentials, request) {
  const { VERCEL_CLIENT_ID, VERCEL_CLIENT_SECRET, VERCEL_INSTALLATION_ID } = credentials;
  const env = { VERCEL_CLIENT_ID, VERCEL_CLIENT_SECRET, VERCEL_INSTALLATION_ID };
  if (!Object.values(env).every((value) => isString(value) && value.trim() === value)) return;
  const token = await mintVercelToken(env, boundedMetadata(request));
  if (accessTokenPattern.test(token)) return token;
}

export async function observeClosedDeployments(options) {
  try {
    const { desired: input, approval, credentials, request } = options;
    const desired = canonicalDesired(input);
    if (!desired || !canonicalRef(desired.branch.head_ref) || typeof request !== "function") return "unknown";
    const row = currentBuildApproval([approval], desired);
    if (!row) return "unknown";
    const accessToken = await deploymentMetadataToken(credentials, request);
    if (!accessToken) return "unknown";
    const metadata = boundedMetadata(request);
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
