import { desiredPreviewEnvironment } from "@deskohub/workspace-cloud-run/preview-environment";
import { previewDatabaseEndpoint } from "@deskohub/workspace-cloud-run/preview-generation";
import { sha256Hex } from "@deskohub/workspace-cloud-run/sha256";
import type { PreviewServiceBindings } from "./preview-environment-target";

const repositoryId = "1015951989";

export const digestOf = (hex: string) => `sha256:${hex.repeat(64)}`;

export interface SyntheticHead {
  readonly sha: string;
  readonly deploymentId: string;
  readonly imageDigest: string;
  readonly buildGeneration: string;
}

/**
 * Synthetic bindings of one PR at one head, at the initial version of its
 * database secret. Every PR shares its head ref pattern and Neon project.
 */
export const headBindings = (
  pr: number,
  head: SyntheticHead
): PreviewServiceBindings => {
  const approval = {
    repository_id: repositoryId,
    pr_number: String(pr),
    head_sha: head.sha,
    head_ref: `feat/pr-${pr}`,
    vercel_deployment_id: head.deploymentId,
    neon_project_id: "test-sandbox",
    neon_branch_id: `br-pr-${pr}`,
  };
  const desired = desiredPreviewEnvironment(approval);
  const endpoint = previewDatabaseEndpoint(
    `postgresql://ep-synthetic-${pr}.example.neon.tech/neondb`
  );
  if (!endpoint) throw new Error("Invalid synthetic endpoint");
  return {
    callback: {
      originDigest: sha256Hex(
        `https://workspace-pr${pr}-${head.sha.slice(0, 6)}.vercel.app`
      ),
    },
    approval,
    rollout: {
      state: "planned",
      action: "provision",
      environment_id: desired.environment_id,
      head_sha: head.sha,
      build_generation: head.buildGeneration,
      deployment_id: head.deploymentId,
      database_branch_id: approval.neon_branch_id,
      image_digest: head.imageDigest,
      image: `${desired.resources.image_repository}@${head.imageDigest}`,
    },
    database: {
      secretId: `${desired.environment_id}-database`,
      endpoint,
      version: "1",
      neonProjectId: approval.neon_project_id,
      neonBranchId: approval.neon_branch_id,
    },
  };
};

export const previousHead = {
  sha: "a".repeat(40),
  deploymentId: "dpl_previous",
  imageDigest: digestOf("a"),
  buildGeneration: "1",
} satisfies SyntheticHead;

export const nextHead = {
  sha: "b".repeat(40),
  deploymentId: "dpl_next",
  imageDigest: digestOf("b"),
  buildGeneration: "2",
} satisfies SyntheticHead;

/** One PR's change from the previous to the next synthetic head. */
export const headChange = (pr: number) => ({
  previous: headBindings(pr, {
    ...previousHead,
    deploymentId: `${previousHead.deploymentId}${pr}`,
  }),
  next: headBindings(pr, {
    ...nextHead,
    deploymentId: `${nextHead.deploymentId}${pr}`,
  }),
});
