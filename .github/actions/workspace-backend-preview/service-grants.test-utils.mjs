// Synthetic service invoker grants and live Cloud Run policies. Nothing here
// reaches Google.
//
// Spelled out as packages/workspace-infrastructure/src/preview/preview-environment-services.ts
// declares them, independent of the reader.
import { memberRow } from "./foundation-grants.test-utils.mjs";
import { parent, sandbox, stack } from "./queue.test-utils.mjs";

/** Each service role's invoker logical ID and invoker account, in the reader's order. */
export const serviceGrantRoles = Object.freeze({
  api: { logicalId: "PreviewEnvironmentApiInvoker", invoker: "frontend-invoker" },
  "tasks-worker": { logicalId: "PreviewEnvironmentTasksWorkerInvoker", invoker: "tasks-invoker" },
  "scheduler-worker": { logicalId: "PreviewEnvironmentSchedulerWorkerInvoker", invoker: "scheduler-invoker" },
});

export const serviceGrantKey = (desired, logicalId) => `${stack}/${desired.environment_id}/${logicalId}.json`;

/** The exact grant the stack passes as props and the provider records as attributes. */
export const serviceGrant = (desired, role, invoker = serviceGrantRoles[role].invoker) => ({
  kind: "run.service",
  name: `${parent}/services/${desired.resources.services[role]}`,
  role: "roles/run.invoker",
  member: `serviceAccount:${desired.resources.service_accounts[invoker]}`,
});

/** The live direct policy Cloud Run returns once the grant is applied. */
export const servicePolicy = (desired, role) => ({
  version: 1,
  etag: "BwYh3Q4qL8E=",
  bindings: [{ role: "roles/run.invoker", members: [serviceGrant(desired, role).member] }],
});

export const googleNotFound = () =>
  Response.json({ error: { code: 404, status: "NOT_FOUND", message: "missing stub-access-token" } }, { status: 404 });

export const putServiceGrants = (world, desired) =>
  Object.fromEntries(Object.entries(serviceGrantRoles).map(([role, { logicalId }]) => {
    const key = serviceGrantKey(desired, logicalId);
    const grant = serviceGrant(desired, role);
    const row = memberRow(logicalId, grant);
    world.putObject(key, row);
    return [role, { key, row }];
  }));

/**
 * The queue sandbox's state bucket with Cloud Run v2 direct policies by full
 * service name. Cloud Run answers only a GET of `:getIamPolicy` that requests
 * policy version 3, and logs and runs hooks like the state bucket.
 */
export const serviceGrantSandbox = () => {
  const world = sandbox();
  const policies = new Map();
  const state = world.request;
  const deploy = (desired) => {
    putServiceGrants(world, desired);
    for (const role of Object.keys(serviceGrantRoles)) {
      const grant = serviceGrant(desired, role);
      policies.set(grant.name, servicePolicy(desired, role));
    }
  };
  const handle = (url, options) => {
    const match = /^\/v2\/(projects\/[^:]+):getIamPolicy$/.exec(url.pathname);
    if (!match || options.method !== "GET" || options.body !== undefined ||
        url.search !== "?options.requestedPolicyVersion=3") {
      return Response.json({}, { status: 400 });
    }
    const policy = policies.get(decodeURIComponent(match[1]));
    return policy === undefined ? googleNotFound() : Response.json(structuredClone(policy));
  };
  const request = async (input, options = {}) => {
    const url = new URL(input);
    if (url.origin !== "https://run.googleapis.com") return state(input, options);
    world.calls.push({ url: String(input), options });
    const response = handle(url, options);
    for (const hook of world.hooks) hook(url, options);
    return response;
  };
  return { ...world, policies, deploy, request };
};

/** The live direct policy of a service no one may invoke: Google omits `bindings`. */
export const closedServicePolicy = () => ({ version: 1, etag: "BwYh3Q5rM9E=" });

/** Closes one PR's API: its invoker row is gone and its direct policy holds no binding. */
export const closeApi = (world, desired) => {
  world.objects.delete(serviceGrantKey(desired, serviceGrantRoles.api.logicalId));
  world.policies.set(serviceGrant(desired, "api").name, closedServicePolicy());
};
