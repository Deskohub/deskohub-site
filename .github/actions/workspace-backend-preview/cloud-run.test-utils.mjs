import {
  desiredPreviewEnvironment,
  previewEnvironmentImageRepository,
  previewEnvironmentLabels,
  previewEnvironmentSecretId,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";

// A synthetic Cloud Run. Every value is a stub; nothing here reaches Google.
const repositoryId = 1015951989;
const accessToken = "stub-access-token";
const parent = "projects/deskohub-workspace-sandbox/locations/europe-west1";
const roles = ["api", "tasks-worker", "scheduler-worker"];
const sha = (char) => char.repeat(40);
const digest = (char) => `sha256:${char.repeat(64)}`;

const desiredFor = (pr, headSha, headRef = `feat/pr-${pr}`) =>
  desiredPreviewEnvironment({
    repository_id: repositoryId,
    pr_number: pr,
    head_sha: headSha,
    head_ref: headRef,
  });

const serviceName = (desired, role) =>
  `${parent}/services/${desired.resources.services[role]}`;

/** What a PR's stack deploys for one role at one head. */
const deployed = (desired, role, overrides = {}) => {
  const headSha = desired.version.head_sha;
  const id = desired.resources.services[role];
  const name = serviceName(desired, role);
  const tag = desired.version.revision_tag;
  const revision = `${id}-${tag}`;
  const labels = {
    ...desired.resources.labels,
    [previewEnvironmentLabels.commit]: headSha,
    "unrelated-label": "https://example.invalid/leak",
  };
  const origin = desired.resources.service_origins[role];
  const accounts = desired.resources.service_accounts;
  const service = {
    name,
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
        image: `${previewEnvironmentImageRepository}@${overrides.digest ?? digest("d")}`,
        env: [
          { name: "WORKSPACE_SERVICE_ROLE", value: role },
          { name: "WORKSPACE_DEPLOYMENT_STAGE", value: "preview" },
          { name: "WORKSPACE_PREVIEW_COMMIT_SHA", value: headSha },
          {
            name: "WORKSPACE_PREVIEW_DEPLOYMENT_ID",
            value: overrides.deployment ?? `dpl_pr${desired.resources.pr_number}`,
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
          {
            name: "DATABASE_URL",
            valueSource: {
              secretKeyRef: {
                secret: previewEnvironmentSecretId(desired.environment_id, "database"),
                version: "4",
              },
            },
          },
          {
            name: "BETTER_AUTH_SECRETS",
            valueSource: {
              secretKeyRef: {
                secret: `projects/deskohub-workspace-sandbox/secrets/${previewEnvironmentSecretId(desired.environment_id, "signing")}`,
                version: "2",
              },
            },
          },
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

export { accessToken, deployed, desiredFor, digest, parent, repositoryId, roles, sandbox, serviceName, sha };
