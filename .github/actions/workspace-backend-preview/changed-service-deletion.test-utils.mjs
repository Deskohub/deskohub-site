// A synthetic Cloud Run region holding one PR whose services successive
// pushes fully updated and whose publishers drained. Every value is a stub;
// nothing here reaches Google.
import { headOf, revisionAt, revisionsPath, servicesPath } from "./changed-revisions.test-utils.mjs";
import { accessToken, deployed, desiredFor, parent, roles, serviceName, sha } from "./cloud-run.test-utils.mjs";
import { doneOperation, operationName, pendingOperation, serviceType } from "./service-deletion.test-utils.mjs";

/** The canonical retirement order of the PR's services. */
export const removalOrder = ["tasks-worker", "scheduler-worker", "api"];

const roleSuffix = { api: "a1", "tasks-worker": "b2", "scheduler-worker": "c3" };

const googleError = (status, text) =>
  Response.json({ error: { code: status, status: text, message: `stub ${accessToken}` } }, { status });

const listed = ({ name, labels }) => ({ name, labels: structuredClone(labels) });

/**
 * One role at `incoming` after `history`: its service at generation
 * `history.length + 1`, requesting and serving only the incoming tag, its
 * serving revision, its empty policy, and a retained revision per earlier
 * head.
 */
const updatedRole = (pr, role, history, incoming) => {
  const desired = desiredFor(pr, incoming.head_sha);
  const { service } = deployed(desired, role, { digest: incoming.image_digest, deployment: incoming.deployment_id });
  const generation = String(history.length + 1);
  const tag = desired.version.revision_tag;
  Object.assign(service, {
    generation,
    observedGeneration: generation,
    etag: `"svc-${roleSuffix[role]}-${generation}"`,
    traffic: [{ type: "TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION", revision: `${desired.resources.services[role]}-${tag}`, percent: 100, tag }],
  });
  const revision = Object.assign(revisionAt(pr, role, incoming), {
    uid: `0f0e0d0c-0b0a-4908-8706-0504030201${roleSuffix[role]}`,
    etag: `"rev-${roleSuffix[role]}-${generation}"`,
  });
  const policy = { version: 1, etag: "BwYh3Q5rM9E=" };
  return { service, revision, policy, retained: history.map((head) => revisionAt(pr, role, head)) };
};

/**
 * PR `pr`'s three services, each updated from `history` to `incoming`.
 * Cloud Run answers GETs of services, revisions and `:getIamPolicy`, both
 * regional lists in pages of `pageSize`, a DELETE of a service pinned to its
 * current etag with `deleteResponse`, which on success also removes its
 * revisions, and GETs of operations with the next of `polls`, then
 * `settled`. Each request
 * is logged in `calls` and runs `hooks` first; `override` may answer it
 * instead. `extra` items join the lists only.
 */
export const changedSandbox = ({
  pr = 17, history = [headOf("1"), headOf("2")], incoming = headOf("3"), pageSize = 4,
} = {}) => {
  const desired = desiredFor(pr, incoming.head_sha);
  const resources = new Map();
  const drained = {};
  for (const role of roles) {
    const live = updatedRole(pr, role, history, incoming);
    drained[role] = live;
    resources.set(live.service.name, live.service);
    resources.set(live.revision.name, live.revision);
    resources.set(`${live.service.name}:getIamPolicy`, live.policy);
    for (const revision of live.retained) resources.set(revision.name, revision);
  }
  const calls = [];
  const hooks = [];
  const polls = [];
  const extra = { services: [], revisions: [] };
  const state = { desired, history, incoming, drained, resources, calls, hooks, polls, extra };
  state.deleteResponse = (role) => Response.json(pendingOperation(state, desired, role));
  // Once `polls` runs out, operations answer `settled`, done by default.
  state.settled = (role) => Response.json(doneOperation(state, desired, role));

  const roleOf = (name) => roles.find((role) => serviceName(desired, role) === name);
  const remove = (role) => {
    const name = serviceName(desired, role);
    for (const key of [...resources.keys()]) {
      if (key === name || key.startsWith(`${name}/`) || key.startsWith(`${name}:`)) resources.delete(key);
    }
  };
  const collection = (kind) => {
    const pattern = kind === "services" ? /\/services\/[^/:]+$/ : /\/services\/[^/:]+\/revisions\/[^/]+$/;
    return [...[...resources.values()].filter(({ name }) => pattern.test(name ?? "")).map(listed), ...extra[kind]];
  };
  const list = (url, kind) => {
    const items = collection(kind);
    const start = Number(url.searchParams.get("pageToken") ?? 0);
    const page = items.slice(start, start + pageSize);
    const next = start + pageSize < items.length ? String(start + pageSize) : undefined;
    return Response.json({ ...(page.length ? { [kind]: page } : {}), ...(next ? { nextPageToken: next } : {}) });
  };

  const handle = (url, options) => {
    if (url.origin !== "https://run.googleapis.com" || options.body !== undefined) return googleError(400, "INVALID_ARGUMENT");
    if (options.method === "GET" && url.pathname === servicesPath) return list(url, "services");
    if (options.method === "GET" && url.pathname === revisionsPath) return list(url, "revisions");
    const path = decodeURIComponent(url.pathname.replace(/^\/v2\//, ""));
    if (options.method === "DELETE") {
      const role = roleOf(path);
      if (!role || [...url.searchParams.keys()].join() !== "etag") return googleError(400, "INVALID_ARGUMENT");
      if (!resources.has(path)) return googleError(404, "NOT_FOUND");
      if (resources.get(path).etag !== url.searchParams.get("etag")) return googleError(409, "ABORTED");
      state.deleting = role;
      const response = state.deleteResponse(role);
      if (response.status === 200) remove(role);
      return response;
    }
    if (options.method !== "GET") return googleError(400, "INVALID_ARGUMENT");
    if (/\/operations\//.test(path)) {
      const next = polls.shift() ?? state.settled;
      return next ? next(state.deleting) : googleError(500, "INTERNAL");
    }
    const query = path.endsWith(":getIamPolicy") ? "?options.requestedPolicyVersion=3" : "";
    if (url.search !== query) return googleError(400, "INVALID_ARGUMENT");
    if (!resources.has(path)) return googleError(404, "NOT_FOUND");
    return Response.json(structuredClone(resources.get(path)));
  };

  state.request = async (input, options = {}) => {
    const url = new URL(input);
    calls.push({ url: String(input), options });
    for (const hook of hooks) hook(url, options);
    return state.override?.(url, options) ?? handle(url, options);
  };
  return state;
};

export const changedOptions = (world, role, extra = {}) => ({
  desired: world.desired, role, accessToken, request: world.request, history: structuredClone(world.history), ...extra,
});

/** Whether a logged call is a regional list rather than a direct read. */
export const isList = ({ url }) => [servicesPath, revisionsPath].includes(new URL(url).pathname);

export {
  accessToken, desiredFor, doneOperation, headOf, operationName, parent, pendingOperation, revisionAt, roles,
  serviceName, serviceType, sha,
};
