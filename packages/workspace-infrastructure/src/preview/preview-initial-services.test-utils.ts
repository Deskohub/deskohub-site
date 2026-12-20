import { createHash } from "node:crypto";
import { testEmailAddress } from "@deskohub/test-email";
import {
  desiredPreviewEnvironment,
  previewEnvironmentSecretId,
  previewSandboxProjectNumber,
} from "@deskohub/workspace-cloud-run/preview-environment";
import {
  previewDatabaseEndpoint,
  taggedCloudRunOrigin,
} from "@deskohub/workspace-cloud-run/preview-generation";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { sha256Hex } from "@deskohub/workspace-cloud-run/sha256";
import * as Effect from "effect/Effect";
import type { PreviewServiceBindings } from "./preview-environment-target";
import {
  type PreviewInitialService,
  previewInitialServices,
} from "./preview-initial-services";

// A synthetic first rollout and Cloud Run. Every value is a stub; nothing
// here reaches Google.

const headSha = "a".repeat(40);
const imageDigest = `sha256:${"d".repeat(64)}`;

/** One PR's approved first rollout, pinning database secret version 1. */
export const initialServiceBindings = (
  prNumber: number,
  version = "1"
): PreviewServiceBindings => {
  const approval = {
    repository_id: String(deskohubRepositoryId),
    pr_number: String(prNumber),
    head_sha: headSha,
    head_ref: `feat/pr-${prNumber}`,
    vercel_deployment_id: `dpl_pr${prNumber}`,
    neon_project_id: "test-sandbox",
    neon_branch_id: `br-pr-${prNumber}`,
  };
  const desired = desiredPreviewEnvironment(approval);
  const endpoint = previewDatabaseEndpoint(
    `postgresql://ep-synthetic-${prNumber}.example.neon.tech/neondb`
  );
  if (!endpoint) throw new Error("Invalid synthetic endpoint");
  return {
    callback: {
      originDigest: sha256Hex(
        `https://workspace-pr${prNumber}-${headSha.slice(0, 6)}.vercel.app`
      ),
    },
    approval,
    rollout: {
      state: "planned",
      action: "provision",
      environment_id: desired.environment_id,
      head_sha: headSha,
      build_generation: "1",
      deployment_id: approval.vercel_deployment_id,
      database_branch_id: approval.neon_branch_id,
      image_digest: imageDigest,
      image: `${desired.resources.image_repository}@${imageDigest}`,
    },
    database: {
      secretId: previewEnvironmentSecretId(desired.environment_id, "database"),
      endpoint,
      version,
      neonProjectId: approval.neon_project_id,
      neonBranchId: approval.neon_branch_id,
    },
  };
};

/** The descriptors of one PR's first rollout; throws if refused. */
export const initialServicesFor = (prNumber: number) =>
  Effect.runPromise(previewInitialServices(initialServiceBindings(prNumber)));

const hex = (seed: string) => createHash("sha256").update(seed).digest("hex");

/** A lowercase version 4 UUID, fixed per service. */
export const syntheticServiceUid = (service: PreviewInitialService) => {
  const digest = hex(service.readUrl);
  const variant = (
    (Number.parseInt(digest[16] ?? "0", 16) & 0x3) |
    0x8
  ).toString(16);
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-${variant}${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
};

const serviceName = (service: PreviewInitialService) =>
  service.readUrl.slice("https://run.googleapis.com/v2/".length);

/** The name of Cloud Run's create operation of one service. */
export const syntheticOperationName = (service: PreviewInitialService) => {
  const [, project, , location] = serviceName(service).split("/");
  const digest = hex(`${service.readUrl}:operation`);
  return `projects/${project}/locations/${location}/operations/${digest.slice(0, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}-${digest.slice(16, 20)}-${digest.slice(20, 32)}`;
};

const subjectOf = (service: PreviewInitialService) => ({
  "@type": "type.googleapis.com/google.cloud.run.v2.Service",
  name: serviceName(service),
  labels: service.body.labels,
  template: service.body.template,
});

/** Cloud Run's create operation of one service, still running. */
export const syntheticRunningOperation = (service: PreviewInitialService) => ({
  name: syntheticOperationName(service),
  metadata: subjectOf(service),
});

/** Cloud Run's create operation of one service, done. */
export const syntheticDoneOperation = (service: PreviewInitialService) => ({
  ...syntheticRunningOperation(service),
  done: true,
  response: { ...subjectOf(service), generation: "1" },
});

/** Cloud Run's v2 answer for one service freshly created from its body. */
export const syntheticReadyService = (service: PreviewInitialService) => {
  const { body } = service;
  const name = serviceName(service);
  const serviceId = name.split("/").at(-1) ?? "";
  const [, , , location] = name.split("/");
  const origin = `https://${serviceId}-${previewSandboxProjectNumber}.${location}.run.app`;
  const [route] = body.traffic;
  const [container] = body.template.containers;
  if (route === undefined || container === undefined) {
    throw new Error("expected one route and one container");
  }
  const revision = `${name}/revisions/${body.template.revision}`;
  return {
    name,
    uid: syntheticServiceUid(service),
    generation: "1",
    labels: body.labels,
    createTime: "2026-12-16T09:14:42.518392741Z",
    updateTime: "2026-12-16T09:14:42.518392741Z",
    creator: testEmailAddress("deployer"),
    lastModifier: testEmailAddress("deployer"),
    ingress: "INGRESS_TRAFFIC_ALL",
    launchStage: "GA",
    scaling: body.scaling,
    template: {
      ...body.template,
      timeout: "300s",
      maxInstanceRequestConcurrency: 80,
      containers: [
        {
          ...container,
          resources: {
            ...container.resources,
            limits: { cpu: "1000m", memory: container.resources.limits.memory },
          },
          ports: [{ name: "http1", containerPort: 8080 }],
          startupProbe: {
            timeoutSeconds: 1,
            periodSeconds: 10,
            failureThreshold: 3,
            httpGet: container.startupProbe.httpGet,
          },
        },
      ],
    },
    traffic: body.traffic,
    observedGeneration: "1",
    terminalCondition: {
      type: "Ready",
      state: "CONDITION_SUCCEEDED",
      lastTransitionTime: "2026-12-16T09:15:31.204118Z",
    },
    conditions: [
      {
        type: "RoutesReady",
        state: "CONDITION_SUCCEEDED",
        lastTransitionTime: "2026-12-16T09:15:31.204118Z",
      },
      {
        type: "ConfigurationsReady",
        state: "CONDITION_SUCCEEDED",
        lastTransitionTime: "2026-12-16T09:15:29.887213Z",
      },
    ],
    latestReadyRevision: revision,
    latestCreatedRevision: revision,
    trafficStatuses: [
      { ...route, uri: taggedCloudRunOrigin(origin, route.tag) },
    ],
    uri: origin,
    urls: [origin, `https://${serviceId}-x7k2q9wzlq-ew.a.run.app`],
    etag: '"CJr5_8sGEJiS4u0B/cHJvamVjdHMvZGVza29odWI"',
  };
};
