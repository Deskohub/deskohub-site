import { describe, expect, test } from "bun:test";
import {
  previewEnvironmentImageRepository,
  previewEnvironmentPrefix,
  previewEnvironmentResources,
  previewEnvironmentState,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { workloadServiceIds } from "../resources/workload-names";
import {
  previewDatabaseSecret,
  previewImageRepository,
  previewRuntimeAccounts,
  previewServices,
  previewStackName,
  previewStateBucket,
} from "./preview-services";

const repositoryId = 1015951989;

// Per-PR environments sit beside the manual pilot, the occupied
// `workspace-api-preview`, nightly and production in one sandbox project.
describe("per-PR preview environments beside existing sandbox resources", () => {
  const existing = [
    ...Object.values(workloadServiceIds),
    ...Object.values(previewServices),
    "workspace-api-preview",
    ...Object.values(previewRuntimeAccounts).map(
      (email) => email.split("@")[0]
    ),
    "workspace-preview-deployer",
    "workspace-nightly-runtime",
    previewDatabaseSecret,
  ];

  test("existing resource names all sit outside the per-PR prefix", () => {
    for (const name of existing) {
      expect(name?.startsWith(previewEnvironmentPrefix)).toBe(false);
    }
  });

  test("keep separate state and images from the pilot", () => {
    expect(previewEnvironmentState.bucket).not.toBe(previewStateBucket);
    expect(previewEnvironmentState.stack).not.toBe(previewStackName);
    expect(previewEnvironmentImageRepository).not.toBe(previewImageRepository);
    const resources = previewEnvironmentResources({
      repositoryId,
      prNumber: 1878,
    });
    expect(resources.project).toBe("deskohub-workspace-sandbox");
    expect(Object.values(resources.services)).not.toContain(
      previewServices.api
    );
  });
});
