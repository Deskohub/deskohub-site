// Asks Vercel for one Git preview deployment of the Workspace project at a
// PR's exact head.
//
// The project must still be the protected Workspace site, built from the
// Workspace app and linked to this repository with `main` as production. The
// create call omits `target`, which Vercel's contract makes a preview, and
// sends nothing but the fixed project and the canonical Git source: no env,
// files, aliases, overrides or settings. It is sent once, never retried, and
// only after the caller's authorization resolves to exactly `true`.
//
// The caller owns authority, duplicate avoidance, journaling and every
// readback. A returned state is Vercel's first word on the build, not proof
// that the preview is or will become ready. Every doubt yields nothing, and
// no URL or other provider field leaves this module.
import { accessTokenPattern, copyDataFields, fail, isObject, parseJson, readBounded } from "./inventory-evidence.mjs";
import { canonicalDesired, requestableRef } from "./inventory-scope.mjs";
import {
  deploymentPattern, ownerId, projectId, protectedWorkspaceProject,
  readWorkspaceDeployment, readWorkspaceProject, repository, repositoryId, teamId,
} from "./target.mjs";

const projectName = "deskohub-workspace-site";
const rootDirectory = "apps/deskohub-workspace";
const [org, repo] = repository.split("/");
const projectUrl = `https://api.vercel.com/v9/projects/${projectId}?teamId=${teamId}`;
const createUrl = `https://api.vercel.com/v13/deployments?teamId=${teamId}`;
const maxReplyBytes = 2 * 1024 * 1024;
const requestTimeoutMs = 15_000;
const createdStates = new Set(["INITIALIZING", "QUEUED", "BUILDING", "READY"]);
// Millisecond timestamps only; a seconds value falls far below the floor.
const earliestCreatedAt = Date.UTC(2020, 0, 1);
const latestCreatedAt = Date.UTC(2100, 0, 1);

const isToken = (value) => typeof value === "string" && accessTokenPattern.test(value);

/** The exact head this PR may deploy, rebuilt from the canonical desired. */
const previewHead = (desired) => {
  const canonical = canonicalDesired(desired);
  const ref = canonical?.branch.vercel_git_branch;
  if (!canonical || ref !== canonical.branch.head_ref || !requestableRef(ref)) return;
  return { ref, sha: canonical.version.head_sha, prId: Number(canonical.resources.pr_number) };
};

/** The JSON object of an exact, unredirected 200 reply from `url`. */
const readReply = async (response, url) => {
  if (!(response instanceof Response)) fail("vercel-reply");
  if (response.status !== 200 || response.redirected || (response.url !== "" && response.url !== url)) {
    await response.body?.cancel().catch(() => {});
    fail("vercel-reply");
  }
  const body = parseJson(await readBounded(response, maxReplyBytes, "vercel-reply"), "vercel-reply");
  if (!isObject(body) || Object.hasOwn(body, "error")) fail("vercel-reply");
  return body;
};

const verifyProject = async (head, accessToken, request) => {
  const project = await readReply(await readWorkspaceProject(accessToken, request), projectUrl);
  const { link } = project;
  return protectedWorkspaceProject(project) &&
    project.name === projectName &&
    project.rootDirectory === rootDirectory &&
    isObject(link) &&
    link.type === "github" &&
    link.org === org &&
    link.repo === repo &&
    link.repoId === repositoryId &&
    link.repoOwnerId === ownerId &&
    link.productionBranch === "main" &&
    link.productionBranch !== head.ref &&
    (link.sourceless === undefined || link.sourceless === false);
};

const validCreatedAt = value => Number.isSafeInteger(value) && value >= earliestCreatedAt && value < latestCreatedAt;
const validId = value => typeof value === "string" && deploymentPattern.test(value);
const agrees = (value, expected) => value === undefined || value === expected;

/** The created deployment's own identity, or nothing for any doubt. */
const createdPreview = (body, { ref, sha, prId }) => {
  const { gitSource: source, meta = {} } = body;
  const repoId = String(repositoryId);
  // Top-level `source` is Vercel's metrics guess, so it is never read.
  const matches = validId(body.id) &&
    body.ownerId === teamId && body.projectId === projectId && body.name === projectName &&
    body.target === null && body.public === false && body.customEnvironment == null &&
    body.type === "LAMBDAS" &&
    validCreatedAt(body.createdAt) &&
    createdStates.has(body.readyState) && agrees(body.status, body.readyState) && agrees(body.state, body.readyState) &&
    isObject(source) && source.type === "github" &&
    (source.repoId === repositoryId || source.repoId === repoId) &&
    source.ref === ref && source.sha === sha &&
    (source.prId === undefined || source.prId === null || source.prId === prId) &&
    agrees(source.org, org) && agrees(source.repo, repo) &&
    isObject(meta) &&
    agrees(meta.githubCommitRef, ref) && agrees(meta.githubCommitSha, sha) &&
    agrees(meta.githubRepoId, repoId) && agrees(meta.githubCommitRepoId, repoId) &&
    agrees(meta.githubCommitOrg, org) && agrees(meta.githubCommitRepo, repo) &&
    agrees(meta.githubOrg, org) && agrees(meta.githubRepo, repo) &&
    agrees(meta.githubPrId, String(prId));
  return matches ? Object.freeze({ id: body.id, createdAt: body.createdAt, state: body.readyState }) : undefined;
};

/**
 * Whether the Workspace project is still the protected, Git-linked site this
 * PR's preview may be created in. One bounded GET with the given token.
 *
 * @param {{ desired: unknown, accessToken: string, request: typeof fetch }} input
 * @returns {Promise<boolean>}
 */
export async function readPreviewDeploymentProject(input) {
  try {
    const fields = copyDataFields(input, ["desired", "accessToken", "request"]);
    const head = fields && previewHead(fields.desired);
    if (!head || typeof fields.request !== "function" || !isToken(fields.accessToken)) return false;
    return await verifyProject(head, fields.accessToken, fields.request);
  } catch {
    return false;
  }
}

/**
 * Verifies the project with `metadataToken`, awaits `authorize()`, and only
 * on exactly `true` sends one create request with `createToken`.
 *
 * @param {{
 *   desired: unknown,
 *   metadataToken: string,
 *   createToken: string,
 *   request: typeof fetch,
 *   authorize: () => boolean | Promise<boolean>,
 * }} input
 * @returns {Promise<Readonly<{ id: string, createdAt: number, state: string }> | undefined>}
 */
export async function requestPreviewDeployment(input) {
  try {
    const fields = copyDataFields(input, ["desired", "metadataToken", "createToken", "request", "authorize"]);
    const head = fields && previewHead(fields.desired);
    if (!head) return;
    const { metadataToken, createToken, request, authorize } = fields;
    if (typeof request !== "function" || typeof authorize !== "function" ||
        !isToken(metadataToken) || !isToken(createToken) || metadataToken === createToken) return;
    const body = JSON.stringify({
      name: projectName,
      project: projectId,
      gitSource: { type: "github", repoId: repositoryId, ref: head.ref, sha: head.sha },
    });
    if (!await verifyProject(head, metadataToken, request)) return;
    if (await authorize() !== true) return;
    const response = await request(createUrl, {
      method: "POST",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${createToken}`,
        "Content-Type": "application/json",
      },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    return createdPreview(await readReply(response, createUrl), head);
  } catch {
    return undefined;
  }
}

// A successful POST need not have created a ready deployment. Read the
// returned ID through the metadata-only integration before reporting it.
export async function confirmRequestedDeployment(input) {
  try {
    const { desired, metadataToken, request, created } = input;
    const head = previewHead(desired);
    const pin = copyDataFields(created, ["id", "createdAt", "state"]);
    if (!head || !isToken(metadataToken) || typeof request !== "function" ||
        !pin || !validId(pin.id) || !validCreatedAt(pin.createdAt) || !createdStates.has(pin.state)) return false;
    const url = "https://api.vercel.com/v13/deployments/" + pin.id + "?withGitRepoInfo=true&teamId=" + teamId;
    const reply = await readWorkspaceDeployment(pin.id, metadataToken, request);
    const observed = createdPreview(await readReply(reply, url), head);
    return observed?.id === pin.id && observed.createdAt === pin.createdAt;
  } catch {
    return false;
  }
}
