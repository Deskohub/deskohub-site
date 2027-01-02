import { ConfiguredCloudTasksPublisher } from "@deskohub/workspace-backend/shared/backend/queue/configured-cloud-tasks-publisher";
import type { QueuePublisher } from "@deskohub/workspace-backend/shared/backend/queue/queue-publisher";
import { desiredPreviewEnvironment } from "@deskohub/workspace-cloud-run/preview-environment";
import { previewSettingPrefix } from "@deskohub/workspace-cloud-run/preview-environment-proof";
import {
  type PreviewRole,
  previewAutomationQueues,
  previewBackendBranchTag,
  previewHoldCleanupQueues,
  previewProject,
  previewServiceOrigin,
} from "@deskohub/workspace-cloud-run/preview-generation";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { sandboxServiceAccount } from "@deskohub/workspace-infrastructure/src/config/stack-config.test-utils";
import { previewEnvironmentServiceProps } from "@deskohub/workspace-infrastructure/src/preview/preview-environment-service-props";
import {
  type PreviewTarget,
  previewImageRepository,
  previewServiceProps,
} from "@deskohub/workspace-infrastructure/src/preview/preview-services";
import { ConfigProvider, Effect } from "effect";
import { FetchHttpClient } from "effect/http";
import { target } from "./preview-environment-routes.test-utils";

/**
 * The manual sandbox preview as the backend preview workflow deploys it: a
 * synthetic target whose public origin is the immutable Vercel deployment the
 * operator approved.
 */
export const manualPreviewTarget: PreviewTarget = {
  pr: "8",
  binding: {
    commitSha: "a".repeat(40),
    deploymentId: "dpl_syntheticPreview",
    branchTag: previewBackendBranchTag("feature/synthetic-checkout"),
    databaseEndpoint: "d".repeat(64),
  },
  neonBranch: "br-synthetic-preview",
  image: `${previewImageRepository}@sha256:${"e".repeat(64)}`,
  signingVersion: "3",
  publicOrigin: "https://workspace-immutable-synthetic.vercel.app",
  databaseVersion: "5",
  workerBaseOrigin: previewServiceOrigin("tasks-worker"),
};

/** Synthetic sandbox invokers for the manual workers. */
export const manualPreviewWorkerInvokers = {
  tasks: sandboxServiceAccount("preview-tasks", previewProject),
  scheduler: sandboxServiceAccount("preview-scheduler", previewProject),
};

/** The approved cache invalidation opt-in, sharing the tasks invoker. */
export const manualPreviewCacheInvalidation = {
  bypassVersion: "31",
  invokerEmail: manualPreviewWorkerInvokers.tasks,
};

const googleCalendarVersions = {
  GOOGLE_CALENDAR_PRIVATE_KEY: "11",
  GOOGLE_CALENDAR_SALES_ID: "12",
  GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL: "13",
  GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID: "14",
};
export const providerTarget: PreviewTarget = {
  ...manualPreviewTarget,
  workerInvokers: manualPreviewWorkerInvokers,
  dotyposVersions: {
    DOTYPOS_API_URL: "21",
    DOTYPOS_BRANCH_ID: "22",
    DOTYPOS_CLIENT_ID: "23",
    DOTYPOS_CLIENT_SECRET: "24",
    DOTYPOS_CLOUD_ID: "25",
    DOTYPOS_EMPLOYEE_ID: "26",
    DOTYPOS_REFRESH_TOKEN: "27",
  },
  workerProviders: { googleCalendarVersions },
};
export const paymentTarget: PreviewTarget = {
  ...providerTarget,
  sealedStateKeysVersion: "41",
  accountingSnapshotKey: { keyId: "PREVIEW_2026", version: "42" },
  capabilitySigningVersion: "43",
  paymentQueues: "enabled",
};

export const holdCleanupTarget: PreviewTarget = {
  ...paymentTarget,
  holdCleanupQueue:
    previewHoldCleanupQueues["workspace-reservation-hold-cleanup"].queueId,
};

/** The manual preview deployments used to check refused queue topics. */
export const manualPreviewDeployments: readonly PreviewTarget[] = [
  manualPreviewTarget,
  { ...manualPreviewTarget, cacheInvalidation: manualPreviewCacheInvalidation },
  { ...manualPreviewTarget, workerInvokers: manualPreviewWorkerInvokers },
  providerTarget,
  paymentTarget,
  holdCleanupTarget,
  {
    ...holdCleanupTarget,
    emailApiKeyVersion: "51",
    automationQueue: previewAutomationQueues.manual,
  },
];

/**
 * Every setting named as a preview's that the manual or the per-PR stack
 * declares on a service.
 */
export const declaredPreviewSettings = (): ReadonlyArray<string> => {
  const expected = target();
  const perPr = {
    desired: desiredPreviewEnvironment({
      repository_id: deskohubRepositoryId,
      pr_number: expected.prNumber,
      head_ref: expected.headRef,
      head_sha: expected.commitSha,
    }),
    image: manualPreviewTarget.image,
    deploymentId: expected.deploymentId,
    neonBranchId: expected.neonBranchId,
    databaseVersion: "1",
    databaseEndpoint: expected.databaseEndpoint,
    callbackOriginDigest: "7".repeat(64),
  };
  const services = (
    ["api", "tasks-worker", "scheduler-worker"] as const
  ).flatMap((role) => [
    previewEnvironmentServiceProps(role, perPr),
    ...manualPreviewDeployments.map((deployment) =>
      previewServiceProps(role, deployment)
    ),
  ]);
  const names = services.flatMap(({ template }) =>
    template.containers.flatMap(({ env }) => env.map(({ name }) => name))
  );
  return [...new Set(names)]
    .filter((name) => name.startsWith(previewSettingPrefix))
    .sort();
};

/** A role's container environment, each secret reference a synthetic value. */
const serviceEnvironment = (role: PreviewRole, deployment: PreviewTarget) => {
  const [container] = previewServiceProps(role, deployment).template.containers;
  return Object.fromEntries(
    (container?.env ?? []).map((variable) => [
      variable.name,
      "value" in variable ? variable.value : `synthetic-${variable.name}`,
    ])
  );
};

/**
 * Publishes through the Cloud Tasks publisher a role's template configures,
 * recording each Cloud Tasks request instead of sending it.
 */
export const publishFromTemplate = async (
  role: PreviewRole,
  deployment: PreviewTarget,
  publication: Effect.Effect<unknown, unknown, QueuePublisher>
) => {
  const requests: { endpoint: string; body: unknown }[] = [];
  const fetch = Object.assign(
    async (url: RequestInfo | URL, init?: RequestInit) => {
      const endpoint = String(url);
      if (new URL(endpoint).hostname === "metadata.google.internal") {
        return Response.json({ access_token: "synthetic", expires_in: 3600 });
      }
      requests.push({
        endpoint,
        body: JSON.parse(await new Response(init?.body).text()),
      });
      return Response.json({});
    },
    { preconnect: globalThis.fetch.preconnect }
  );
  const result = await publication.pipe(
    Effect.provide(ConfiguredCloudTasksPublisher),
    Effect.provideService(FetchHttpClient.Fetch, fetch),
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown(serviceEnvironment(role, deployment))
      )
    ),
    Effect.result,
    Effect.runPromise
  );
  return { requests, result };
};
