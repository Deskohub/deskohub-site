import {
  ImageDigest,
  type WorkspaceStackConfig,
  type WorkspaceWorkload,
} from "../config/stack-config";

export const workspaceApiServiceId = "workspace-api";
export const workspaceArtifactRepositoryId = "workspace";
export const workspaceImageName = "workspace";

/**
 * Registry cleanup keeps every image tagged with this prefix. The release
 * flow pins each image a rollback may still run with one such tag.
 */
export const workspaceImagePinTagPrefix = "pinned-";

/** An image's rollback pin tag, named by its digest so it never moves. */
export const workspaceImagePinTag = (imageDigest: ImageDigest) =>
  `${workspaceImagePinTagPrefix}${imageDigest.slice("sha256:".length)}`;

const pinTagPattern = new RegExp(
  `^${workspaceImagePinTagPrefix}([a-f0-9]{64})$`
);

/** The image a rollback pin tag pins, or null for any other tag. */
export const imageDigestOfPinTag = (tag: string): ImageDigest | null => {
  const hex = pinTagPattern.exec(tag)?.[1];
  return hex === undefined ? null : ImageDigest.make(`sha256:${hex}`);
};

export const workloadServiceIds = {
  api: workspaceApiServiceId,
  "tasks-worker": "workspace-tasks-worker",
  "scheduler-worker": "workspace-scheduler-worker",
  webhooks: "workspace-webhooks",
} satisfies Record<WorkspaceWorkload, string>;

/**
 * The deterministic run.app URL of a service. Declarations use it so
 * queue and schedule targets need no apply-time output; readback checks
 * that the live service reports the same URL.
 */
export const workloadHost = (
  config: WorkspaceStackConfig,
  workload: WorkspaceWorkload
) =>
  `${workloadServiceIds[workload]}-${config.projectNumber}.${config.region}.run.app`;

export const workloadUrl = (
  config: WorkspaceStackConfig,
  workload: WorkspaceWorkload
) => `https://${workloadHost(config, workload)}`;

/** The runtime identity a workload's revisions run as. */
export const workloadRuntimeServiceAccount = (
  config: WorkspaceStackConfig,
  workload: WorkspaceWorkload
) => {
  switch (workload) {
    case "api":
      return config.serviceAccounts.apiRuntime;
    case "tasks-worker":
      return config.serviceAccounts.tasksWorkerRuntime;
    case "scheduler-worker":
      return config.serviceAccounts.schedulerWorkerRuntime;
    case "webhooks":
      return config.serviceAccounts.webhooksRuntime;
  }
};

/**
 * The OIDC audience for a private worker: its deterministic HTTPS URL, which
 * Cloud Run accepts natively and which differs per worker and project.
 */
export const workloadAudience = (
  config: WorkspaceStackConfig,
  workload: WorkspaceWorkload
) => workloadUrl(config, workload);

/** The image reference, pinned by digest; Cloud Run never resolves a tag. */
export const workspaceImageReference = (
  config: WorkspaceStackConfig,
  imageDigest: ImageDigest
) =>
  `${config.region}-docker.pkg.dev/${config.projectId}/${workspaceArtifactRepositoryId}/${workspaceImageName}@${imageDigest}`;

export const workspaceLabels = (config: WorkspaceStackConfig) => ({
  "deskohub-app": "workspace",
  "deskohub-stage": config.stage,
});

/** A Secret Manager secret's resource name in the stage's project. */
export const secretResourceName = (
  config: WorkspaceStackConfig,
  secretId: string
) => `projects/${config.projectId}/secrets/${secretId}`;
