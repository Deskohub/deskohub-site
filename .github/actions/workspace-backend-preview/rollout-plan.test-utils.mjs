import {
  desiredPreviewEnvironment,
  previewEnvironmentLabels,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { repositoryId } from "./target.mjs";

// A synthetic sandbox. Every value is a stub; nothing reaches a provider.
const sha = (char) => char.repeat(40);
const digest = (char) => `sha256:${char.repeat(64)}`;
const roles = ["api", "tasks-worker", "scheduler-worker"];
const present = (value) => ({ state: "present", value });
const absent = { state: "absent" };

const liveRequest = (pr, headSha) => ({
  schema: "workspace-preview-request/v1",
  request_id: `pr-${pr}-${headSha}`,
  environment_key: `pr-${pr}`,
  repository_id: repositoryId,
  pr_number: pr,
  head_sha: headSha,
  head_ref: `feat/pr-${pr}`,
  base_ref: "main",
  demand: "preview-and-e2e",
  flows: "admin",
  run_e2e: true,
});

const input = (pr, headSha, inventory) => {
  const request = liveRequest(pr, headSha);
  return {
    requested: { ...request, environment: desiredPreviewEnvironment(request) },
    live: { ok: true, request },
    inventory,
  };
};

const deploymentFor = (pr) => `dpl_pr${pr}`;
const branchFor = (pr) => `br-pr-${pr}`;

/** One environment's resources, all ready at the head unless overridden. */
const observation = (pr, headSha, overrides = {}, pin = { version: "4", endpoint: "b".repeat(64) }) => {
  const desired = desiredPreviewEnvironment(liveRequest(pr, headSha));
  const imageDigest = digest(String(pr % 10));
  const service = (role) => present({
    name: desired.resources.services[role],
    ready: true,
    labels: { ...desired.resources.labels, [previewEnvironmentLabels.commit]: headSha },
    commit_sha: headSha,
    image_digest: imageDigest,
    deployment_id: deploymentFor(pr),
    database_branch_id: branchFor(pr),
    database_version: pin.version,
    database_endpoint: pin.endpoint,
    branch_tag: desired.branch.backend_branch_tag,
  });
  const queue = (topic) => present({
    name: desired.resources.queues[topic],
    environment_id: desired.environment_id,
    owned: true,
    target_safe: true,
    grants_safe: true,
    running: true,
    pending: false,
  });
  return {
    frontend: present({
      deployment_id: deploymentFor(pr),
      git_ref: desired.branch.vercel_git_branch,
      commit_sha: headSha,
      ready: true,
    }),
    database: present({
      branch_id: branchFor(pr),
      database_endpoint: pin.endpoint,
      branch_name: desired.branch.neon_branch_name,
      integration_owned: true,
    }),
    image: present({
      tag: desired.version.image_tag,
      digest: imageDigest,
      labels: { ...desired.resources.labels, [previewEnvironmentLabels.commit]: headSha },
    }),
    builds: present({ generation: "42", in_flight: [] }),
    services: Object.fromEntries(roles.map((role) => [role, service(role)])),
    queues: Object.fromEntries(Object.keys(desired.resources.queues).map((topic) => [topic, queue(topic)])),
    ...overrides,
  };
};

const inventoryOf = (observed) => {
  const calls = [];
  return {
    calls,
    observe: (desired) => {
      calls.push(desired.environment_id);
      return typeof observed === "function" ? observed(desired) : observed;
    },
  };
};

export { absent, branchFor, deploymentFor, digest, input, inventoryOf, liveRequest, observation, present, sha };
