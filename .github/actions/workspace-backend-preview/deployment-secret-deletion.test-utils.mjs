import { createHash } from "node:crypto";
import { deployReaders, stack } from "./deployment-reader-state.test-utils.mjs";
import { accessToken, desiredFor, project, projectNumber, replication } from "./secret-container.test-utils.mjs";

// A synthetic sandbox holding one PR's drained deployment record secret, a
// same-head sibling PR's and a second deployment of the same PR. Names are
// spelled out here, independent of the shared helpers. Every value is a
// stub; nothing here reaches Google.
export const sampleDeploymentId = "dpl_syntheticRetired17";
export const otherDeploymentId = "dpl_syntheticCurrent17";
export const environmentStack = "DeskohubWorkspacePreviewEnvironment";
export const bucket = "deskohub-workspace-sandbox-preview-environments-state";
export const createTime = "2026-12-01T10:00:00.123456Z";
export const etag = '"16a1b2c3d4e5f6"';
export const versionCreateTime = "2026-12-01T10:05:00.5Z";
export const versionEtag = '"version-one"';
export const policyEtag = "BwYAAAAAAAA=";
export const secretApi = "https://secretmanager.googleapis.com/v1";
export { accessToken, desiredFor, project, projectNumber, stack };

export const recordNames = (desired, deploymentId) => {
  const hash = createHash("sha256").update(deploymentId).digest("hex");
  const secretId = `${desired.environment_id}-runtime-${hash}`;
  const logicalId = `PreviewRecord${hash.slice(0, 40)}`;
  return {
    secretId,
    logicalId,
    key: `${stack}/${desired.environment_id}/${logicalId}.json`,
    url: `${secretApi}/projects/${project}/secrets/${secretId}`,
    name: `projects/${projectNumber}/secrets/${secretId}`,
  };
};

export const rowFor = (names) => ({
  kind: "resource",
  resourceType: "GCP.SecretManager.Secret",
  fqn: names.logicalId,
  logicalId: names.logicalId,
  instanceId: "stub-instance",
  providerVersion: 1,
  status: "deleting",
  downstream: [],
  bindings: [],
  props: { secretId: names.secretId, replication: replication() },
  attr: {
    name: names.name,
    secretId: names.secretId,
    project,
    labels: {},
    annotations: {},
    replication: replication(),
    createTime,
    etag,
    topics: [],
    versionAliases: {},
  },
});

export const secretFor = (desired, names) => ({
  name: names.name,
  replication: replication(),
  createTime,
  labels: {
    "alchemy-stack": stack.toLowerCase(),
    "alchemy-stage": desired.environment_id,
    "alchemy-id": names.logicalId.toLowerCase(),
  },
  etag,
});

export const versionFor = (names, number = "1") => ({
  name: `${names.name}/versions/${number}`,
  createTime: versionCreateTime,
  state: "ENABLED",
  replicationStatus: replication(),
  etag: versionEtag,
  clientSpecifiedPayloadChecksum: true,
});

export const notFound = () =>
  Response.json({ error: { code: 404, status: "NOT_FOUND", message: `gone ${accessToken}` } }, { status: 404 });

/**
 * State rows and secrets by ID, with a request log. `hooks` run after each
 * request is handled; `replies` can replace a reply by method and URL.
 */
export const sandbox = () => {
  const objects = new Map();
  const secrets = new Map();
  const calls = [];
  const hooks = [];
  const replies = [];
  let generation = 100;
  const putObject = (key, body) => objects.set(key, { generation: String(++generation), body });
  const deploy = (desired, deploymentId) => {
    const names = recordNames(desired, deploymentId);
    putObject(names.key, rowFor(names));
    secrets.set(names.secretId, {
      meta: secretFor(desired, names),
      versions: [versionFor(names)],
      numbered: new Map([["1", versionFor(names)]]),
      policy: { version: 1, etag: policyEtag },
    });
    return names;
  };
  const handleStorage = (url, options) => {
    if (options.method !== "GET") return Response.json({}, { status: 405 });
    const listing = /^\/storage\/v1\/b\/([^/]+)\/o$/.exec(url.pathname);
    const media = /^\/storage\/v1\/b\/([^/]+)\/o\/([^/]+)$/.exec(url.pathname);
    if ((listing ?? media)?.[1] !== bucket) return Response.json({}, { status: 404 });
    if (listing) {
      const prefix = url.searchParams.get("prefix");
      const items = [...objects]
        .filter(([key]) => key.startsWith(prefix))
        .map(([name, { generation }]) => ({ name, generation }));
      return Response.json(items.length ? { items } : {});
    }
    const object = objects.get(decodeURIComponent(media[2]));
    if (!object || object.generation !== url.searchParams.get("generation")) return Response.json({}, { status: 404 });
    return Response.json(structuredClone(object.body));
  };
  const handleSecret = (url, options) => {
    const match = /^\/v1\/projects\/deskohub-workspace-sandbox\/secrets\/([^/:]+)(.*)$/.exec(url.pathname);
    if (!match) return Response.json({}, { status: 400 });
    const [, id, rest] = match;
    const secret = secrets.get(decodeURIComponent(id));
    if (options.method === "DELETE") {
      if (rest !== "" || options.body !== undefined) return Response.json({}, { status: 400 });
      if (!secret) return notFound();
      if (url.searchParams.get("etag") !== secret.meta.etag) {
        return Response.json({ error: { code: 400, status: "FAILED_PRECONDITION" } }, { status: 400 });
      }
      secrets.delete(decodeURIComponent(id));
      return Response.json({});
    }
    if (options.method !== "GET" || options.body !== undefined) return Response.json({}, { status: 405 });
    if (!secret) return notFound();
    if (rest === "" && url.search === "") return Response.json(structuredClone(secret.meta));
    if (rest === ":getIamPolicy" && url.searchParams.get("options.requestedPolicyVersion") === "3") {
      return Response.json(structuredClone(secret.policy));
    }
    if (rest === "/versions" && url.searchParams.get("pageSize") === "2") {
      return Response.json({ versions: structuredClone(secret.versions) });
    }
    const numbered = /^\/versions\/([0-9]+)$/.exec(rest);
    if (numbered && url.search === "") {
      const version = secret.numbered.get(numbered[1]);
      return version ? Response.json(structuredClone(version)) : notFound();
    }
    return Response.json({}, { status: 400 });
  };
  const request = async (input, options = {}) => {
    calls.push({ url: String(input), options });
    await new Promise((resolve) => setTimeout(resolve, 1));
    const url = new URL(input);
    if (url.pathname.endsWith(":access")) throw new Error("payload access is forbidden");
    const replaced = replies.find((reply) => reply.method === options.method && reply.matches(url));
    const response = replaced
      ? replaced.reply(url, options)
      : url.origin === "https://storage.googleapis.com"
        ? handleStorage(url, options)
        : url.origin === "https://secretmanager.googleapis.com"
          ? handleSecret(url, options)
          : Response.json({}, { status: 400 });
    for (const hook of hooks) hook(url, options);
    return response;
  };
  return { objects, secrets, calls, hooks, replies, putObject, deploy, request };
};

/**
 * One PR's drained deployment secret under a held record stack lease, beside
 * a same-head sibling PR's and the PR's current deployment's secret, with the
 * verified expectations the caller passes.
 */
export const drainedDeployment = ({ pr = 17, deploymentId = sampleDeploymentId } = {}) => {
  const world = sandbox();
  const desired = desiredFor(pr);
  const sibling = desiredFor(pr + 1);
  const names = world.deploy(desired, deploymentId);
  const siblingNames = world.deploy(sibling, deploymentId);
  const currentNames = world.deploy(desired, otherDeploymentId);
  const lease = `${stack}/${desired.environment_id}/__lease__.json`;
  const putLease = (token = "synthetic-owner", expiresAt = Date.now() + 60_000) =>
    world.putObject(lease, { token, expiresAt });
  putLease();
  const secret = { generation: world.objects.get(names.key).generation, createTime, etag };
  const version = { version: "1", createTime: versionCreateTime, etag: versionEtag };
  const authorized = [];
  const input = {
    desired,
    deploymentId,
    secret,
    version,
    policyEtag,
    accessToken,
    request: world.request,
    owned: async () => true,
    authorize: async () => {
      authorized.push(world.calls.length);
      return true;
    },
  };
  // Reader rows a grant would leave behind, for drift cases.
  const addReaders = (phase) => deployReaders(world, desired, deploymentId, phase).keys;
  return { world, desired, sibling, names, siblingNames, currentNames, lease, putLease, input, authorized, addReaders };
};

export const secretOf = (world, names) => world.secrets.get(names.secretId);
export const deletes = (world) => world.calls.filter(({ options }) => options.method === "DELETE");
