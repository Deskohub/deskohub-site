// A synthetic sandbox of one closed, drained preview's delivery services:
// its Alchemy state bucket, its three Cloud Run services and both regional
// Cloud Run lists. Every value is a stub; nothing here reaches Google.
import {
  previewAccountLogicalIds, previewDeliveryStep, previewDeliverySteps, previewServiceInvokerLogicalIds,
  previewServiceLogicalIds,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { principalIndex, uniqueIdFor } from "./account.test-utils.mjs";
import { callbackOriginDigest, digest, putServiceRow, roles, sandbox as cloudRunSandbox } from "./cloud-run.test-utils.mjs";
import { memberRow } from "./foundation-grants.test-utils.mjs";
import { accessToken, desiredFor, now, sandbox as stateSandbox, sha, stack } from "./queue.test-utils.mjs";
import { serviceGrant, serviceGrantKey } from "./service-grants.test-utils.mjs";

export const location = "projects/deskohub-workspace-sandbox/locations/europe-west1";
export const runApi = "https://run.googleapis.com/v2";
export const storageApi = "https://storage.googleapis.com/storage/v1";
export const servicesList = `${runApi}/${location}/services`;
export const revisionsList = `${servicesList}/-/revisions`;
export const workers = ["tasks-worker", "scheduler-worker"];
const grantedEtag = "BwYh3Q4qL8E=";
const emptyEtags = { api: "BwYh3Q5rM9E=", "tasks-worker": "BwYh3Q6sN0E=", "scheduler-worker": "BwYh3Q7tO1E=" };

export const leaseKey = (desired) => `${stack}/${desired.environment_id}/__lease__.json`;
export const rowKey = (desired, logicalId) => `${stack}/${desired.environment_id}/${logicalId}.json`;

/** The approved rollout and writer a drained preview stays bound to. */
export const expectedFor = (desired) => ({
  approval: { vercel_deployment_id: `dpl_pr${desired.resources.pr_number}` },
  rollout: {
    state: "planned", action: "provision", environment_id: desired.environment_id,
    head_sha: desired.version.head_sha, build_generation: "1",
    deployment_id: `dpl_pr${desired.resources.pr_number}`,
    database_branch_id: `br-pr-${desired.resources.pr_number}`,
    image_digest: digest("d"), image: `${desired.resources.image_repository}@${digest("d")}`,
  },
  repository: {},
  writerEndpoint: "b".repeat(64),
  callbackOriginDigest: callbackOriginDigest(desired),
  deploymentOrigin: "https://stub.invalid",
});

/** The step index after `afterStep`: -1 for null. */
export const stepIndex = (afterStep) =>
  afterStep === null ? -1 : previewDeliverySteps.indexOf(previewDeliveryStep(afterStep));

const removedThrough = (afterStep) => new Set(
  previewDeliverySteps.slice(0, stepIndex(afterStep) + 1).flatMap(({ rows }) => rows.map(({ logicalId }) => logicalId))
);

/** Foundation accounts that remain after `afterStep`, with their recorded unique IDs. */
export const accountsFor = (desired, afterStep = null) => {
  const removed = removedThrough(afterStep);
  return Object.fromEntries(Object.entries(previewAccountLogicalIds).flatMap(([role, id], index) =>
    removed.has(id) ? [] : [[role, { generation: String(500 + index), uniqueId: uniqueIdFor(principalIndex(desired, role)) }]]));
};

/** Turns a deployed role into a first, drained deployment bound to the first database version. */
const drain = (live, role) => {
  live.service.generation = "1";
  live.service.observedGeneration = "1";
  live.service.etag = `"svc-${role}-1"`;
  const database = live.revision.containers[0].env.find((item) => item.name === "DATABASE_URL");
  database.valueSource.secretKeyRef.version = "1";
  if (role === "api") {
    live.policy.etag = emptyEtags.api;
    delete live.policy.bindings;
  } else {
    live.policy.etag = grantedEtag;
  }
  return live;
};

/**
 * One state bucket and one Cloud Run region. `deploy(desired)` puts a PR's
 * closed, drained delivery as it stands with no delivery step taken;
 * `advance(desired, step)` completes one more step. Cloud Run answers GETs
 * of services, revisions and `:getIamPolicy` by exact name, and both
 * regional lists two items per page. Every request is logged in `calls`,
 * runs `hooks` after its answer is fixed, and `override` may answer it.
 */
export const deliverySandbox = () => {
  const state = stateSandbox();
  const run = cloudRunSandbox();
  const live = new Map();
  const listing = (collection) => [...run.resources.values()].filter((item) =>
    collection === "services" ? item.trafficStatuses : item.containers
  ).map(({ name, labels }) => ({ name, labels }));

  const putRow = (desired, role) => {
    const deployed = live.get(desired.environment_id)[role];
    putServiceRow(state, desired, previewServiceLogicalIds[role], deployed, {
      serviceId: desired.resources.services[role], location: desired.resources.region, invokerIamDisabled: false,
    });
  };
  const deploy = (desired) => {
    const deployed = Object.fromEntries(roles.map((role) => [role, drain(run.put(desired, role), role)]));
    live.set(desired.environment_id, deployed);
    for (const role of roles) putRow(desired, role);
    for (const role of workers) {
      const logicalId = previewServiceInvokerLogicalIds[role];
      state.putObject(serviceGrantKey(desired, logicalId), memberRow(logicalId, serviceGrant(desired, role)));
    }
    return deployed;
  };
  const removeService = (desired, role) => {
    const { service, revision } = live.get(desired.environment_id)[role];
    run.resources.delete(service.name);
    run.resources.delete(revision.name);
    run.resources.delete(`${service.name}:getIamPolicy`);
  };
  // Alchemy removes the row, then writes each parent again without it.
  const advance = (desired, stepId) => {
    const step = previewDeliveryStep(stepId);
    for (const { logicalId } of step.rows) state.objects.delete(rowKey(desired, logicalId));
    if (step.kind === "grant" && workers.includes(step.target)) {
      const { policy } = live.get(desired.environment_id)[step.target];
      delete policy.bindings;
      policy.etag = emptyEtags[step.target];
      putRow(desired, step.target);
    }
    if (step.kind === "service") removeService(desired, step.target);
  };
  const advanceThrough = (desired, afterStep) => {
    for (const step of previewDeliverySteps.slice(0, stepIndex(afterStep) + 1)) advance(desired, step.id);
  };

  const calls = [];
  const hooks = [];
  const world = { state, run, live, calls, hooks, deploy, advance, advanceThrough, removeService, putRow };
  const answerRun = (url, options) => {
    if (options.method !== "GET" || options.body !== undefined) return Response.json({}, { status: 400 });
    const collection = url.pathname === new URL(servicesList).pathname ? "services"
      : url.pathname === new URL(revisionsList).pathname ? "revisions" : undefined;
    if (!collection) return run.request(url.href, options);
    const items = listing(collection);
    const start = Number(url.searchParams.get("pageToken") ?? 0);
    const page = items.slice(start, start + 2);
    const next = start + 2 < items.length ? String(start + 2) : undefined;
    return Response.json({ ...(page.length ? { [collection]: page } : {}), ...(next ? { nextPageToken: next } : {}) });
  };
  world.request = async (input, options = {}) => {
    const url = new URL(input);
    calls.push({ url: String(input), options });
    const response = world.override?.(url, options) ??
      (url.origin === "https://run.googleapis.com" ? await answerRun(url, options) : await state.request(input, options));
    for (const hook of hooks) hook(url, options);
    return response;
  };
  return world;
};

export const readerFor = (world, desired, extra = {}) =>
  ({ desired, accessToken, request: world.request, now, ...extra });

export { accessToken, desiredFor, emptyEtags, grantedEtag, now, roles, sha, stack };
