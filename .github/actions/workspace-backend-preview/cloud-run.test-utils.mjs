import { principalIndex, uniqueIdFor } from "./account.test-utils.mjs";
import { previewStateKey } from "./preview-state.mjs";
import { createHash } from "node:crypto";
import {
  desiredPreviewEnvironment,
  previewDeploymentSecret,
  previewRuntimeBindingVariable as runtimeBindingName,
  previewEnvironmentLabels,
  previewEnvironmentSecretId,
  previewImageRegistry,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { previewDeploymentIdPattern } from "../../../packages/workspace-cloud-run/src/preview-identity.mjs";
import { sha256Hex } from "../../../packages/workspace-cloud-run/src/sha256.mjs";

// A synthetic Cloud Run. Every value is a stub; nothing here reaches Google.
const repositoryId = 1015951989;
const accessToken = "stub-access-token";
const parent = "projects/deskohub-workspace-sandbox/locations/europe-west1";
const roles = ["api", "tasks-worker", "scheduler-worker"];
const applicationSettingsVariable = "WORKSPACE_PREVIEW_APPLICATION_SETTINGS";
const sha = (char) => char.repeat(40);
const digest = (char) => `sha256:${char.repeat(64)}`;

const desiredFor = (pr, headSha, headRef = `feat/pr-${pr}`) =>
  desiredPreviewEnvironment({
    repository_id: repositoryId,
    pr_number: pr,
    head_sha: headSha,
    head_ref: headRef,
  });

/**
 * The digest of the frontend origin a PR head's tasks-worker calls back,
 * spelled as provider-inventory.test-utils `host` spells that head's
 * deployment. Inlined here: that module imports this one.
 */
const callbackOriginDigest = (desired) => {
  const { head_sha: headSha } = desired.version;
  return sha256Hex(`https://workspace-pr${desired.resources.pr_number}-${headSha.slice(0, 6)}.vercel.app`);
};

/** A lowercase version 4 UUID, fixed per PR and role. */
const serviceUid = (desired, role) => {
  const hex = createHash("sha256")
    .update(`${desired.environment_id}:${role}`)
    .digest("hex");
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

/** A UTC RFC 3339 create time with Google's nanoseconds, fixed per PR and role. */
const serviceCreateTime = (desired, role) => {
  const day = String((desired.resources.pr_number % 28) + 1).padStart(2, "0");
  const minute = String(roles.indexOf(role) * 7 + 11).padStart(2, "0");
  return `2026-11-${day}T08:${minute}:42.518392741Z`;
};


/**
 * The pinned runtime binding a revision bound to `deployment` carries. A
 * fixture whose deployment ID is malformed on purpose carries none: the
 * deployment check refuses that revision first.
 */
const runtimeBindingEnv = (desired, deployment) =>
  typeof deployment === "string" && previewDeploymentIdPattern.test(deployment)
    ? [
        {
          name: runtimeBindingName,
          valueSource: {
            secretKeyRef: { secret: previewDeploymentSecret(desired.environment_id, deployment).secretId, version: "1" },
          },
        },
      ]
    : [];

const serviceName = (desired, role) =>
  `${parent}/services/${desired.resources.services[role]}`;

/** What a PR's stack deploys for one role at one head. */
const deployed = (desired, role, overrides = {}) => {
  const headSha = desired.version.head_sha;
  const id = desired.resources.services[role];
  const name = serviceName(desired, role);
  const tag = desired.version.revision_tag;
  const revision = `${id}-${tag}`;
  const deployment = overrides.deployment ?? `dpl_pr${desired.resources.pr_number}`;
  const labels = {
    ...desired.resources.labels,
    [previewEnvironmentLabels.commit]: headSha,
    "unrelated-label": "https://example.invalid/leak",
  };
  const origin = desired.resources.service_origins[role];
  const accounts = desired.resources.service_accounts;
  const service = {
    name,
    uid: serviceUid(desired, role),
    createTime: serviceCreateTime(desired, role),
    uri: origin,
    urls: [origin],
    labels,
    generation: "3",
    observedGeneration: "3",
    reconciling: false,
    invokerIamDisabled: false,
    terminalCondition: { type: "Ready", state: "CONDITION_SUCCEEDED" },
    latestReadyRevision: `${name}/revisions/${revision}`,
    latestCreatedRevision: `${name}/revisions/${revision}`,
    trafficStatuses: [
      {
        type: "TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION",
        revision,
        percent: 100,
        tag,
        uri: origin.replace("https://", `https://${tag}---`),
      },
    ],
  };
  const revisionBody = {
    name: `${name}/revisions/${revision}`,
    service: id,
    labels: { ...labels },
    generation: "1",
    observedGeneration: "1",
    reconciling: false,
    conditions: [
      { type: "Ready", state: "CONDITION_SUCCEEDED" },
      { type: "ContainerHealthy", state: "CONDITION_SUCCEEDED" },
    ],
    serviceAccount: role === "api" ? accounts.api : accounts.worker,
    containers: [
      {
        image: `${previewImageRegistry(desired.environment_id).image}@${overrides.digest ?? digest("d")}`,
        env: [
          { name: "WORKSPACE_SERVICE_ROLE", value: role },
          { name: "WORKSPACE_DEPLOYMENT_STAGE", value: "preview" },
          { name: "WORKSPACE_PREVIEW_COMMIT_SHA", value: headSha },
          {
            name: "WORKSPACE_PREVIEW_DEPLOYMENT_ID",
            value: deployment,
          },
          {
            name: "WORKSPACE_PREVIEW_BRANCH_TAG",
            value: desired.branch.backend_branch_tag,
          },
          {
            name: "WORKSPACE_PREVIEW_NEON_BRANCH_ID",
            value: `br-pr-${desired.resources.pr_number}`,
          },
          {
            name: "WORKSPACE_PREVIEW_WORKER_ORIGIN",
            value: desired.resources.service_origins["tasks-worker"].replace("https://", `https://${tag}---`),
          },
          { name: "WORKSPACE_PREVIEW_DATABASE_ENDPOINT", value: "b".repeat(64) },
          ...(role === "tasks-worker"
            ? [
                {
                  name: "WORKSPACE_PREVIEW_CALLBACK_ORIGIN_SHA256",
                  value: overrides.callbackOriginDigest ?? callbackOriginDigest(desired),
                },
              ]
            : []),
          {
            name: "DATABASE_URL",
            valueSource: {
              secretKeyRef: {
                secret: previewEnvironmentSecretId(desired.environment_id, "database"),
                version: "4",
              },
            },
          },
          ...runtimeBindingEnv(desired, deployment),
          ...(role === "api" || role === "tasks-worker"
            ? [
                {
                  name: applicationSettingsVariable,
                  valueSource: {
                    secretKeyRef: {
                      secret: `projects/deskohub-workspace-sandbox/secrets/${previewEnvironmentSecretId(desired.environment_id, "settings")}`,
                      version: "1",
                    },
                  },
                },
              ]
            : []),
        ],
      },
    ],
  };
  const bindings = [
    {
      role: "roles/run.invoker",
      members:
        role === "tasks-worker"
          ? [`serviceAccount:${accounts["tasks-invoker"]}`]
          : role === "scheduler-worker"
            ? [`serviceAccount:${accounts["scheduler-invoker"]}`]
            : [`serviceAccount:${accounts["frontend-invoker"]}`],
    },
  ];
  return { service, revision: revisionBody, policy: { version: 1, bindings } };
};

/** A sandbox holding resources by full name, with a request log. */
const sandbox = () => {
  const resources = new Map();
  const calls = [];
  const put = (desired, role, overrides) => {
    const { service, revision, policy } = deployed(desired, role, overrides);
    resources.set(service.name, service);
    resources.set(revision.name, revision);
    resources.set(`${service.name}:getIamPolicy`, policy);
    return { service, revision, policy };
  };
  const putAll = (desired, overrides) =>
    Object.fromEntries(roles.map((role) => [role, put(desired, role, overrides)]));
  const request = async (input, options = {}) => {
    calls.push({ url: String(input), options });
    const url = new URL(input);
    const key = decodeURIComponent(url.pathname.replace(/^\/v2\//, ""));
    const query = key.endsWith(":getIamPolicy") ? "?options.requestedPolicyVersion=3" : "";
    if (url.origin !== "https://run.googleapis.com" || url.search !== query) {
      return Response.json({ error: { code: 400 } }, { status: 400 });
    }
    if (!resources.has(key)) {
      return Response.json(
        { error: { code: 404, status: "NOT_FOUND", message: `${key} at ${accessToken}` } },
        { status: 404 }
      );
    }
    return Response.json(structuredClone(resources.get(key)));
  };
  return { resources, calls, put, putAll, request };
};

// Save a separate copy of the provider outputs so later service changes
// do not silently update the settled state too.
export const putServiceRow = (store, desired, logicalId, { service, revision }, props) => {
  const key = previewStateKey(desired.resources.state.stage, logicalId);
  const { name, uri, uid, generation, createTime, latestCreatedRevision, latestReadyRevision } = service;
  const runtime = revision.serviceAccount === desired.resources.service_accounts.api ? "api" : "worker";
  const row = {
    kind: "resource", resourceType: "GCP.Run.Service", logicalId, fqn: logicalId,
    status: "created", bindings: [], props: structuredClone(props),
    attr: {
      name, serviceId: props.serviceId, project: desired.resources.project, location: props.location,
      uid, generation, createTime, uri, latestCreatedRevision, latestReadyRevision,
      serviceAccount: revision.serviceAccount, invokerIamDisabled: service.invokerIamDisabled,
      serviceAccountUniqueId: uniqueIdFor(principalIndex(desired, runtime)),
      managedServiceAccount: false, reconciling: service.reconciling,
      terminalConditionState: service.terminalCondition.state,
    },
  };
  store.putObject(key, row);
  return { key, row };
};

export {
  accessToken, callbackOriginDigest, deployed, desiredFor, digest, parent, repositoryId, roles, runtimeBindingName, sandbox, serviceCreateTime,
  serviceName, serviceUid, sha,
};
