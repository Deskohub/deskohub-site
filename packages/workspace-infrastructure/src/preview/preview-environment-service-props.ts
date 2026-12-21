// The Cloud Run service of one role in one PR's on-demand preview
// environment, as the literal props the per-PR stack declares. Pure and
// offline. The caller validates the target. This helper also rejects worker
// origins that cannot carry the revision tag.
//
// The shape matches what the protected Cloud Run inventory
// (.github/actions/workspace-backend-preview/cloud-run-inventory.mjs) accepts
// as this environment's revision: the canonical labels with the full head
// commit on service and template, the revision `<service>-c-<16 hex>` taking
// all traffic under its own tag, the role's runtime account, an image by
// digest, a private invoker policy, the shared plain bindings and the
// database, runtime record and (on api and tasks-worker only) PR application
// settings pinned to version "1" of separate secrets. Scheduler-worker omits
// the application settings env binding even though it shares the worker Google
// service account with tasks-worker, and no role declares individual settings
// or origin overrides (the trusted startup builds only those verified settings
// and derives the current origin from the runtime record). Only the tasks
// worker receives the fingerprint of the approved frontend origin.
//
// The worker origin is the tasks worker's own head revision tag, derived only
// from the environment's declared worker origin and revision tag; it reads no
// connection URL and no secret.

import type { ServiceProps } from "@alchemy.run/gcp/Run/Service";
import { previewApplicationSettingsVariable } from "@deskohub/workspace-cloud-run/preview-application-settings";
import {
  previewApplicationSettingsRoles,
  previewCallbackOriginFingerprintVariable,
  previewDeploymentSecret,
  previewEnvironmentLabels,
  previewEnvironmentSecretId,
  previewRuntimeBindingVariable,
  previewServiceAccounts,
} from "@deskohub/workspace-cloud-run/preview-environment";
import {
  type PreviewRole,
  taggedCloudRunOrigin,
} from "@deskohub/workspace-cloud-run/preview-generation";

import type { PreviewEnvironmentTarget } from "./preview-environment-target";

/** The container port every role serves on. */
const port = 8080;

/** Upper bound of instances per role; every role scales to zero. */
const maxInstanceCount: Readonly<Record<PreviewRole, number>> = {
  api: 3,
  "tasks-worker": 1,
  "scheduler-worker": 1,
};

/** The tasks worker's head revision origin of one PR's environment. */
const previewWorkerOrigin = ({ desired }: PreviewEnvironmentTarget) => {
  const origin = taggedCloudRunOrigin(
    desired.resources.service_origins["tasks-worker"],
    desired.version.revision_tag
  );
  if (!origin) {
    throw new Error("Invalid preview worker origin");
  }
  return origin;
};

/** The service props of one role of one PR's environment at one head. */
export const previewEnvironmentServiceProps = (
  role: PreviewRole,
  target: PreviewEnvironmentTarget
) => {
  const { desired } = target;
  const { resources, version, branch } = desired;
  const serviceId = resources.services[role];
  const revision = `${serviceId}-${version.revision_tag}`;
  const workerOrigin = previewWorkerOrigin(target);
  const labels = {
    ...resources.labels,
    [previewEnvironmentLabels.commit]: version.head_sha,
  };
  return {
    serviceId,
    location: resources.region,
    invokerIamDisabled: false,
    labels,
    // Cloud Run omits the default minimum of zero on readback. Declaring
    // zero explicitly would cause the provider to patch both scaling blocks.
    scaling: { maxInstanceCount: maxInstanceCount[role] },
    template: {
      revision,
      labels,
      serviceAccount:
        resources.service_accounts[previewServiceAccounts[role].runtime],
      scaling: {
        maxInstanceCount: maxInstanceCount[role],
      },
      containers: [
        {
          image: target.image,
          env: [
            { name: "WORKSPACE_SERVICE_ROLE", value: role },
            { name: "WORKSPACE_DEPLOYMENT_STAGE", value: "preview" },
            { name: "WORKSPACE_PREVIEW_COMMIT_SHA", value: version.head_sha },
            {
              name: "WORKSPACE_PREVIEW_DEPLOYMENT_ID",
              value: target.deploymentId,
            },
            {
              name: "WORKSPACE_PREVIEW_BRANCH_TAG",
              value: branch.backend_branch_tag,
            },
            {
              name: "WORKSPACE_PREVIEW_NEON_BRANCH_ID",
              value: target.neonBranchId,
            },
            {
              name: "WORKSPACE_PREVIEW_DATABASE_ENDPOINT",
              value: target.databaseEndpoint,
            },
            { name: "WORKSPACE_PREVIEW_WORKER_ORIGIN", value: workerOrigin },
            ...(role === "tasks-worker"
              ? [
                  {
                    name: previewCallbackOriginFingerprintVariable,
                    value: target.callbackOriginDigest,
                  },
                ]
              : []),
            {
              name: previewRuntimeBindingVariable,
              valueSource: {
                secretKeyRef: {
                  secret: previewDeploymentSecret(
                    desired.environment_id,
                    target.deploymentId
                  ).secretId,
                  version: "1",
                },
              },
            },
            {
              name: "DATABASE_URL",
              valueSource: {
                secretKeyRef: {
                  secret: previewEnvironmentSecretId(
                    desired.environment_id,
                    "database"
                  ),
                  version: target.databaseVersion,
                },
              },
            },
            ...(previewApplicationSettingsRoles.includes(role)
              ? [
                  {
                    name: previewApplicationSettingsVariable,
                    valueSource: {
                      secretKeyRef: {
                        secret: previewEnvironmentSecretId(
                          desired.environment_id,
                          "settings"
                        ),
                        version: "1",
                      },
                    },
                  },
                ]
              : []),
          ],
          resources: {
            limits: { memory: "1Gi" },
            cpuIdle: true,
            startupCpuBoost: true,
          },
          ports: [{ containerPort: port }],
          startupProbe: { httpGet: { path: "/healthz", port } },
        },
      ],
    },
    traffic: [
      {
        type: "TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION",
        revision,
        percent: 100,
        tag: version.revision_tag,
      },
    ],
  } satisfies ServiceProps;
};
