// Read-only policy check of the sandbox repository that holds every PR's
// on-demand preview image.
//
// `verifyPreviewRegistry` answers one question before an image is published
// for a claimed generation: is `previewEnvironmentImageRepository` the exact
// sandbox Docker repository it should be, and does it refuse to move a tag?
// A tag that cannot move binds the PR's `<environment ID>-<head SHA>` tag to
// one digest, so a later push for another PR or generation cannot replace it.
//
// It sends one GET to Artifact Registry v1 `projects.locations.repositories.get`
// and requires, from the `Repository` resource:
// - `name` exactly `projects/<sandbox>/locations/<region>/repositories/<id>`,
// - `format` `DOCKER` and `mode` `STANDARD_REPOSITORY`, with no remote or
//   virtual repository config,
// - `dockerConfig.immutableTags` exactly `true`, and
// - `registryUri`, when the response has one, naming the same repository.
//
// Anything else, including a missing, unreadable, redirected or malformed
// answer, is `false`. No provider message, URL or credential is returned or
// logged, and the token is sent only to the fixed Artifact Registry API host.
//
// The sandbox setup tool shares the same read through
// `observePreviewImageRepository`, which tells a repository Google affirms is
// absent apart from one it cannot vouch for, and takes the create request it
// sends when absent from `previewImageRepositoryCreation`.
import { accessTokenPattern, fail, hasExactKeys, isObject, parseJson, readBounded } from "./inventory-evidence.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";
import {
  previewEnvironmentImageRepository,
  previewSandboxProject,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";

/** The only repository this check accepts, as its parts. */
const location = "europe-west1";
const repositoryId = "workspace-preview-environments";
const imageName = "backend";
const registryUri = `${location}-docker.pkg.dev/${previewSandboxProject}/${repositoryId}`;
const repositoryName = `projects/${previewSandboxProject}/locations/${location}/repositories/${repositoryId}`;

/** The only host the access token is ever sent to. */
const apiOrigin = "https://artifactregistry.googleapis.com";
const repositoryUrl = `${apiOrigin}/v1/${repositoryName}`;
export const previewImagePackage = `${repositoryName}/packages/${imageName}`;
export const previewImageTagsUrl = `${apiOrigin}/v1/${previewImagePackage}/tags`;

/** A Repository resource is a few KiB; cleanup policies stay well inside this. */
const maxRepositoryBytes = 256 * 1024;
const requestTimeoutMs = 30_000;

/** Only a desired environment that rebuilds exactly and uses this repository. */
export const registryEnvironment = (desired) => {
  const canonical = canonicalDesired(desired);
  return (
    canonical !== undefined &&
    canonical.resources.image_repository === previewEnvironmentImageRepository &&
    previewEnvironmentImageRepository === `${registryUri}/${imageName}`
  ) ? canonical.environment_id : undefined;
};

/** The Repository resource, or `undefined` only for Google's own NOT_FOUND. */
const readRepository = async (request, accessToken) => {
  let response;
  try {
    response = await request(repositoryUrl, {
      method: "GET",
      headers: { Accept: "application/json", Authorization: `Bearer ${accessToken}` },
      redirect: "error",
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
  } catch {
    fail("registry-unreadable");
  }
  if (!(response instanceof Response)) fail("registry-unreadable");
  if (response.redirected || (response.status !== 200 && response.status !== 404)) {
    await response.body?.cancel().catch(() => {});
    fail("registry-unreadable");
  }
  const bytes = await readBounded(response, maxRepositoryBytes, "registry-unreadable");
  const body = parseJson(bytes, "registry-malformed");
  if (response.status === 404) {
    return body?.error?.code === 404 && body?.error?.status === "NOT_FOUND"
      ? undefined
      : fail("registry-unreadable");
  }
  return body;
};

const hasRequiredPolicy = (repository) =>
  isObject(repository) &&
  repository.name === repositoryName &&
  repository.format === "DOCKER" &&
  repository.mode === "STANDARD_REPOSITORY" &&
  repository.remoteRepositoryConfig === undefined &&
  repository.virtualRepositoryConfig === undefined &&
  (repository.registryUri === undefined || repository.registryUri === registryUri) &&
  isObject(repository.dockerConfig) &&
  repository.dockerConfig.immutableTags === true;

/**
 * Whether the sandbox repository for `desired`'s image is the exact standard
 * Docker repository with immutable tags. Resolves to `true` or `false` only;
 * never throws. Has no default transport: the caller passes `request`.
 * @param {{ desired: unknown, accessToken: unknown, request: unknown }} input
 * @returns {Promise<boolean>}
 */
export const verifyPreviewRegistry = async (input) => {
  try {
    const { desired, accessToken, request } = input;
    if (!registryEnvironment(desired)) return false;
    if (typeof accessToken !== "string" || !accessTokenPattern.test(accessToken)) return false;
    if (typeof request !== "function") return false;
    return hasRequiredPolicy(await readRepository(request, accessToken));
  } catch {
    return false;
  }
};

/**
 * What the sandbox holds at the preview image repository's exact name:
 * - `"absent"` only when Google answers 404 `NOT_FOUND` for it,
 * - `"present"` only for the exact standard Docker repository with immutable
 *   tags that `verifyPreviewRegistry` accepts,
 * - `"unknown"` for anything else, including a repository with another
 *   configuration and any invalid input, transport failure or malformed answer.
 * Sends at most one metadata GET; never throws. Has no default transport: the
 * caller passes exactly `{ accessToken, request }`.
 * @param {{ accessToken: unknown, request: unknown }} input
 * @returns {Promise<"absent" | "present" | "unknown">}
 */
export const observePreviewImageRepository = async (input) => {
  try {
    if (!isObject(input) || !hasExactKeys(input, ["accessToken", "request"])) return "unknown";
    const { accessToken, request } = input;
    if (typeof accessToken !== "string" || !accessTokenPattern.test(accessToken)) return "unknown";
    if (typeof request !== "function") return "unknown";
    if (previewEnvironmentImageRepository !== `${registryUri}/${imageName}`) return "unknown";
    const repository = await readRepository(request, accessToken);
    if (repository === undefined) return "absent";
    return hasRequiredPolicy(repository) ? "present" : "unknown";
  } catch {
    return "unknown";
  }
};

/**
 * The Artifact Registry v1 `projects.locations.repositories.create` request
 * for the dedicated preview image repository: a standard Docker repository
 * with immutable tags, and nothing else. Returns a fresh plain value on every
 * call; the caller sends `body` as JSON with `POST`.
 * @returns {{ url: string, body: { format: "DOCKER", mode: "STANDARD_REPOSITORY", dockerConfig: { immutableTags: true } } }}
 */
export const previewImageRepositoryCreation = () => ({
  url: `${apiOrigin}/v1/projects/${previewSandboxProject}/locations/${location}/repositories?repositoryId=${repositoryId}`,
  body: {
    format: "DOCKER",
    mode: "STANDARD_REPOSITORY",
    dockerConfig: { immutableTags: true },
  },
});
