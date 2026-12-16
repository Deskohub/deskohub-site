// Synthetic Alchemy state for one PR's registry stack. Nothing here reaches Google.
import {
  previewImageRegistry,
  previewRegistryLogicalId,
  previewRegistryProps,
  previewSandboxProject,
  previewSandboxRegion,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";

/**
 * The settled row the registry stack writes for the PR's repository, as the
 * beta.87 `GCP.ArtifactRegistry.Repository` provider records it: the shared
 * props, and `toAttrs` output with the Alchemy ownership labels stripped.
 * `created` becomes both `createTime` and `updateTime`. Returns a fresh
 * JSON-serializable object on every call.
 * @param {ReturnType<typeof import("../../../packages/workspace-cloud-run/src/preview-environment.mjs").desiredPreviewEnvironment>} desired
 * @param {string} created an RFC 3339 UTC timestamp, e.g. `2026-12-01T10:00:00.123456Z`
 */
export const previewRegistryRow = (desired, created) => {
  const registry = previewImageRegistry(desired.environment_id);
  return {
    kind: "resource",
    resourceType: "GCP.ArtifactRegistry.Repository",
    fqn: previewRegistryLogicalId,
    logicalId: previewRegistryLogicalId,
    instanceId: "stub-instance",
    providerVersion: 0,
    status: "created",
    downstream: [],
    bindings: [],
    props: previewRegistryProps({
      repositoryId: desired.resources.repository_id,
      prNumber: desired.resources.pr_number,
    }),
    attr: {
      name: registry.name,
      repositoryId: registry.id,
      project: previewSandboxProject,
      location: previewSandboxRegion,
      format: "DOCKER",
      mode: "STANDARD_REPOSITORY",
      labels: { ...desired.resources.labels },
      registryUri: registry.registryUri,
      immutableTags: true,
      cleanupPolicyDryRun: false,
      sizeBytes: "0",
      createTime: created,
      updateTime: created,
    },
  };
};
