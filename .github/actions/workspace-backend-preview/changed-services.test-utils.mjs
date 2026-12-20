// A synthetic sandbox of one PR whose incoming head replaces its outgoing
// head one service at a time: its Alchemy state bucket, its three Cloud Run
// services with every retained revision and both regional Cloud Run lists.
// Every value is a stub; nothing here reaches Google.
import { previewServiceInvokerLogicalIds, previewServiceLogicalIds } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { headOf, moveOrder, revisionAt } from "./changed-revisions.test-utils.mjs";
import { deployed, desiredFor, putServiceRow, roles } from "./cloud-run.test-utils.mjs";
import { accountsFor, emptyEtags, grantedEtag } from "./delivery-services.test-utils.mjs";
import { memberRow } from "./foundation-grants.test-utils.mjs";
import { accessToken, now, sandbox as stateSandbox, stack } from "./queue.test-utils.mjs";
import { serviceGrant, serviceGrantKey } from "./service-grants.test-utils.mjs";

export const location = "projects/deskohub-workspace-sandbox/locations/europe-west1";
export const runApi = "https://run.googleapis.com/v2";
export const servicesPath = `/v2/${location}/services`;
export const revisionsPath = `/v2/${location}/services/-/revisions`;
export const workers = ["tasks-worker", "scheduler-worker"];

export const leaseKey = (desired) => `${stack}/${desired.environment_id}/__lease__.json`;
export const rowKey = (desired, logicalId) => `${stack}/${desired.environment_id}/${logicalId}.json`;
export const serviceEtag = (role, generation) => `"svc-${role}-${generation}"`;

/** The roles a rollout through `through` has moved, in move order. */
export const movedThrough = (through) =>
  through === null ? [] : moveOrder.slice(0, moveOrder.indexOf(through) + 1);

/** The approved rollout of `incoming` and the history it replaces. */
export const expectedFor = (desired, { history, incoming, through }) => ({
  history: structuredClone(history),
  through,
  rollout: {
    state: "planned", action: "provision", environment_id: desired.environment_id,
    head_sha: incoming.head_sha, build_generation: "1",
    deployment_id: incoming.deployment_id,
    database_branch_id: incoming.database_branch_id,
    image_digest: incoming.image_digest,
    image: `${desired.resources.image_repository}@${incoming.image_digest}`,
  },
  writerEndpoint: incoming.writer_endpoint,
  callbackOriginDigest: incoming.callback_origin_digest,
});

const policyFor = (desired, role) => role === "api"
  ? { version: 1, etag: emptyEtags.api }
  : { version: 1, etag: grantedEtag, bindings: [{ role: "roles/run.invoker", members: [serviceGrant(desired, role).member] }] };

/**
 * One rollout of PR `pr`: `history` deployed one head after another, then
 * the roles through `through` moved to `incoming`. Returns the world, the
 * incoming head's desired environment, the default reader inputs and the
 * live service, revisions and policy of each role.
 *
 * Cloud Run answers GETs of services, revisions and `:getIamPolicy` by
 * exact name, and both regional lists two items per page. Every request is
 * logged in `calls`, runs `hooks` after its answer is fixed, and `override`
 * may answer it.
 */
export const changedSandbox = ({
  pr = 17,
  history = [headOf("1")],
  incoming = headOf("9"),
  through = null,
} = {}) => {
  const state = stateSandbox();
  const resources = new Map();
  const desired = desiredFor(pr, incoming.head_sha);
  const moved = movedThrough(through);
  const live = {};
  for (const role of roles) {
    const heads = moved.includes(role) ? [...history, incoming] : history;
    const current = heads.at(-1);
    const { service } = deployed(desiredFor(pr, current.head_sha), role, {
      digest: current.image_digest, deployment: current.deployment_id,
    });
    const generation = String(heads.length);
    Object.assign(service, { generation, observedGeneration: generation, etag: serviceEtag(role, generation) });
    const { type, revision, tag, percent } = service.trafficStatuses[0];
    service.traffic = [{ type, revision, tag, percent }];
    const revisions = heads.map((head) => revisionAt(pr, role, head));
    const policy = policyFor(desired, role);
    resources.set(service.name, service);
    for (const revision of revisions) resources.set(revision.name, revision);
    resources.set(`${service.name}:getIamPolicy`, policy);
    const { row } = putServiceRow(state, desired, previewServiceLogicalIds[role], { service, revision: revisions.at(-1) }, {
      serviceId: desired.resources.services[role], location: desired.resources.region, invokerIamDisabled: false,
    });
    row.status = generation === "1" ? "created" : "updated";
    live[role] = { service, revisions, policy, current };
  }
  for (const role of workers) {
    const logicalId = previewServiceInvokerLogicalIds[role];
    state.putObject(serviceGrantKey(desired, logicalId), memberRow(logicalId, serviceGrant(desired, role)));
  }

  const calls = [];
  const hooks = [];
  const extra = { services: [], revisions: [] };
  const listing = (collection) => [
    ...[...resources.values()].filter((item) => collection === "services" ? item.trafficStatuses : item.containers),
    ...extra[collection],
  ].map(({ name, labels }) => ({ name, labels: structuredClone(labels) }));
  const answerRun = (url, options) => {
    if (options.method !== "GET" || options.body !== undefined) return Response.json({}, { status: 400 });
    const collection = url.pathname === servicesPath ? "services" : url.pathname === revisionsPath ? "revisions" : undefined;
    if (collection) {
      const items = listing(collection);
      const start = Number(url.searchParams.get("pageToken") ?? 0);
      const page = items.slice(start, start + 2);
      const next = start + 2 < items.length ? String(start + 2) : undefined;
      return Response.json({ ...(page.length ? { [collection]: page } : {}), ...(next ? { nextPageToken: next } : {}) });
    }
    const name = decodeURIComponent(url.pathname.replace(/^\/v2\//, ""));
    const query = name.endsWith(":getIamPolicy") ? "?options.requestedPolicyVersion=3" : "";
    if (url.search !== query) return Response.json({ error: { code: 400 } }, { status: 400 });
    if (!resources.has(name)) return Response.json({ error: { code: 404, status: "NOT_FOUND" } }, { status: 404 });
    return Response.json(structuredClone(resources.get(name)));
  };
  const world = { state, resources, live, extra, calls, hooks, desired, history, incoming, through };
  world.request = async (input, options = {}) => {
    const url = new URL(input);
    calls.push({ url: String(input), options });
    const response = world.override?.(url, options) ??
      (url.origin === "https://run.googleapis.com" ? answerRun(url, options) : await state.request(input, options));
    for (const hook of hooks) hook(url, options);
    return response;
  };
  world.reader = (more = {}) => ({ desired, accessToken, request: world.request, now, ...more });
  world.expected = () => expectedFor(desired, { history, incoming, through });
  world.accounts = () => accountsFor(desired, null);
  world.rowKey = (logicalId) => rowKey(desired, logicalId);
  return world;
};

export { accessToken, emptyEtags, grantedEtag, headOf, now, roles, stack };
