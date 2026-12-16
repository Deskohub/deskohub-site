// The same PR-specific identity binds a registry policy read, the OCI
// manifest and its config, and the trusted publication destination. No
// provider URL or build output can select the repository.
import { isDeepStrictEqual } from "node:util";
import {
  previewImageRegistry, previewRegistryLogicalId, previewRegistryProps, previewRegistryStack,
  previewSandboxProject, previewSandboxRegion,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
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

// Alchemy adds lowercased ownership labels when reconciling the exact
// registered props. No other owner, mutable tag or competing cleanup policy
// can select which images survive until the PR is closed.
const hasRequiredPolicy = (repository, scope) => {
  const { desired, environmentId, registry } = scope;
  const props = previewRegistryProps({
    repositoryId: desired.resources.repository_id, prNumber: desired.resources.pr_number,
  });
  const labels = {
    ...props.labels,
    "alchemy-stack": previewRegistryStack.toLowerCase(),
    "alchemy-stage": environmentId,
    "alchemy-id": previewRegistryLogicalId.toLowerCase(),
  };
  return isObject(repository) &&
    repository.name === registry.name &&
    repository.format === props.format &&
    repository.mode === props.mode &&
    isDeepStrictEqual(repository.labels, labels) &&
    isDeepStrictEqual(repository.dockerConfig, props.dockerConfig) &&
    repository.remoteRepositoryConfig === undefined &&
    repository.virtualRepositoryConfig === undefined &&
    repository.kmsKeyName === undefined &&
    (repository.cleanupPolicies === undefined || isEmptyRecord(repository.cleanupPolicies)) &&
    (repository.cleanupPolicyDryRun === undefined || repository.cleanupPolicyDryRun === false) &&
    (repository.registryUri === undefined || repository.registryUri === registry.registryUri) &&
    isUtcTimestamp(repository.createTime, { fractionalSeconds: true });
};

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
