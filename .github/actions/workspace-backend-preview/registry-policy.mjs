// The same PR-specific identity binds a registry policy read, the OCI
// manifest and its config, and the trusted publication destination. No
// provider URL or build output can select the repository.
import { isDeepStrictEqual } from "node:util";
import { previewImageRegistry, previewSandboxProject, previewSandboxRegion } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { absent, accessTokenPattern, imageTagPattern, isEmptyRecord, isObject, isUtcTimestamp, present, unknown } from "./inventory-evidence.mjs";
import { canonicalDesired } from "./inventory-scope.mjs";
import { readResource } from "./provider-read.mjs";

export const registryHost = `${previewSandboxRegion}-docker.pkg.dev`;
export const artifactRegistry = "https://artifactregistry.googleapis.com/v1";

export const previewImageScope = (input) => {
  const desired = canonicalDesired(input);
  if (!desired) return undefined;
  const { environment_id: environmentId, version, resources } = desired;
  const registry = previewImageRegistry(environmentId);
  const repositoryPath = `${previewSandboxProject}/${registry.id}/backend`;
  if (
    registry.image !== `${registryHost}/${repositoryPath}` ||
    resources.image_repository !== registry.image ||
    !imageTagPattern.test(version.image_tag) ||
    version.image_tag !== `${environmentId}-${version.head_sha}`
  ) return undefined;
  return {
    registry, desired, environmentId, repositoryPath,
    tag: version.image_tag, headSha: version.head_sha, labels: resources.labels,
  };
};

// Bind the repository to the PR across all heads. The commit label stays
// on each image. A cleanup policy could prune versions behind the controller.
const creationBody = ({ labels }) => ({
  format: "DOCKER",
  mode: "STANDARD_REPOSITORY",
  labels,
  dockerConfig: { immutableTags: true },
});

// Description only. An absent repository is never authorization to create.
export const previewImageRepositoryCreation = (desired) => {
  const scope = previewImageScope(desired);
  if (!scope) return undefined;
  const parent = `projects/${previewSandboxProject}/locations/${previewSandboxRegion}`;
  return {
    url: `${artifactRegistry}/${parent}/repositories?repositoryId=${scope.registry.id}`,
    body: creationBody(scope),
  };
};

const hasRequiredPolicy = (repository, scope) =>
  isObject(repository) &&
  repository.name === scope.registry.name &&
  Object.entries(creationBody(scope)).every(([key, value]) => isDeepStrictEqual(repository[key], value)) &&
  repository.remoteRepositoryConfig === undefined &&
  repository.virtualRepositoryConfig === undefined &&
  repository.kmsKeyName === undefined &&
  (repository.cleanupPolicies === undefined || isEmptyRecord(repository.cleanupPolicies)) &&
  (repository.cleanupPolicyDryRun === undefined || repository.cleanupPolicyDryRun === false) &&
  (repository.registryUri === undefined || repository.registryUri === scope.registry.registryUri) &&
  isUtcTimestamp(repository.createTime, { fractionalSeconds: true });

// Keep the creation timestamp as private evidence. Recreating a repository
// under the same name must invalidate a plan, even if its labels still match.
export async function observePreviewImageRepository(input) {
  const reason = "registry-unverified";
  try {
    const { desired, accessToken, request } = input;
    const scope = previewImageScope(desired);
    if (!scope || typeof request !== "function" ||
        typeof accessToken !== "string" || !accessTokenPattern.test(accessToken)) return unknown(reason);
    const value = await readResource(request, accessToken, `${artifactRegistry}/${scope.registry.name}`, {
      reason, maxBytes: 256 * 1024,
    });
    if (value === undefined) return absent();
    return hasRequiredPolicy(value, scope) ? present({ created: value.createTime }) : unknown(reason);
  } catch {
    return unknown(reason);
  }
}
