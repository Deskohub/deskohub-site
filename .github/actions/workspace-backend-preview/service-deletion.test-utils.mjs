// A synthetic Cloud Run that can delete a drained preview service. Every
// value is a stub; nothing here reaches Google.
import { previewSandboxProjectNumber } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { accessToken, desiredFor, roles, sandbox, serviceName, sha } from "./cloud-run.test-utils.mjs";

export const serviceType = "type.googleapis.com/google.cloud.run.v2.Service";
const region = "europe-west1";
const numbered = (name) => name.replace("projects/deskohub-workspace-sandbox/", `projects/${previewSandboxProjectNumber}/`);

export const operationName = (id = "op-7f3a", project = previewSandboxProjectNumber) =>
  `projects/${project}/locations/${region}/operations/${id}`;

/** Cloud Run's view of the service in a delete operation, by project number. */
export const operationService = (world, desired, role) => {
  const name = serviceName(desired, role);
  return { "@type": serviceType, name: numbered(name), uid: world.drained[role].service.uid };
};

export const pendingOperation = (world, desired, role, extra = {}) =>
  ({ name: operationName(), metadata: operationService(world, desired, role), ...extra });

export const doneOperation = (world, desired, role, extra = {}) =>
  pendingOperation(world, desired, role, { done: true, response: operationService(world, desired, role), ...extra });

const googleError = (status, code, text) => Response.json({ error: { code, status: text, message: `stub ${accessToken}` } }, { status });

const roleSuffix = { api: "a1", "tasks-worker": "b2", "scheduler-worker": "c3" };

/** Turns a deployed role into a drained first deployment. */
const drain = (live, role) => {
  live.service.generation = "1";
  live.service.observedGeneration = "1";
  live.service.etag = `"svc-${roleSuffix[role]}-1"`;
  live.revision.uid = `0f0e0d0c-0b0a-4908-8706-0504030201${roleSuffix[role]}`;
  live.revision.etag = `"rev-${roleSuffix[role]}-1"`;
  const database = live.revision.containers[0].env.find((item) => item.name === "DATABASE_URL");
  database.valueSource.secretKeyRef.version = "1";
  live.policy.etag = "BwYh3Q5rM9E=";
  delete live.policy.bindings;
  return live;
};

/**
 * One PR's three drained services. Cloud Run answers GETs of services,
 * revisions and `:getIamPolicy` like the inventory sandbox, a DELETE of a
 * service pinned to its current etag with `deleteResponse`, and GETs of
 * operations with the next of `polls`. Each request is logged in `calls`
 * and runs `hooks` first; `override` may answer it instead.
 */
export const deletionSandbox = (desired = desiredFor(17, sha("a"))) => {
  const world = sandbox();
  const drained = Object.fromEntries(roles.map((role) => [role, drain(world.put(desired, role), role)]));
  const calls = [];
  const hooks = [];
  const polls = [];
  const state = { desired, drained, calls, hooks, polls, resources: world.resources };
  state.deleteResponse = (role) => Response.json(pendingOperation(state, desired, role));
  polls.push((role) => Response.json(doneOperation(state, desired, role)));

  const remove = (role) => {
    const { service, revision } = drained[role];
    world.resources.delete(service.name);
    world.resources.delete(revision.name);
    world.resources.delete(`${service.name}:getIamPolicy`);
  };
  const roleOf = (name) => roles.find((role) => serviceName(desired, role) === name);

  const handle = (url, options) => {
    if (url.origin !== "https://run.googleapis.com" || options.body !== undefined) return googleError(400, 400, "INVALID_ARGUMENT");
    const path = decodeURIComponent(url.pathname.replace(/^\/v2\//, ""));
    if (options.method === "DELETE") {
      const role = roleOf(path);
      const etag = url.searchParams.get("etag");
      if (!role || [...url.searchParams.keys()].join() !== "etag") return googleError(400, 400, "INVALID_ARGUMENT");
      if (!world.resources.has(path)) return googleError(404, 404, "NOT_FOUND");
      if (world.resources.get(path).etag !== etag) return googleError(409, 409, "ABORTED");
      state.deleting = role;
      const response = state.deleteResponse(role);
      if (response.status === 200) remove(role);
      return response;
    }
    if (options.method !== "GET") return googleError(400, 400, "INVALID_ARGUMENT");
    if (/\/operations\//.test(path)) {
      const next = polls.shift();
      return next ? next(state.deleting) : googleError(500, 500, "INTERNAL");
    }
    const query = path.endsWith(":getIamPolicy") ? "?options.requestedPolicyVersion=3" : "";
    if (url.search !== query) return googleError(400, 400, "INVALID_ARGUMENT");
    if (!world.resources.has(path)) return googleError(404, 404, "NOT_FOUND");
    return Response.json(structuredClone(world.resources.get(path)));
  };

  state.request = async (input, options = {}) => {
    const url = new URL(input);
    calls.push({ url: String(input), options });
    for (const hook of hooks) hook(url, options);
    return state.override?.(url, options) ?? handle(url, options);
  };
  return state;
};

export const readerOptions = (world, role, extra = {}) =>
  ({ desired: world.desired, role, accessToken, request: world.request, ...extra });

export { accessToken, desiredFor, roles, serviceName, sha };
