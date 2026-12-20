import {
  desiredPreviewEnvironment,
  previewDatabaseSecretLogicalIds,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { previewDatabaseSecretStateKey } from "./environment-secret.mjs";

// A synthetic sandbox. Every value is a stub; nothing here reaches Google.
const repositoryId = 1015951989;
const accessToken = "stub-access-token";
const project = "deskohub-workspace-sandbox";
const projectNumber = "759037106024";
const bucket = "deskohub-workspace-sandbox-preview-environments-state";
const stack = "DeskohubWorkspacePreviewEnvironment";
const logicalId = previewDatabaseSecretLogicalIds.secret;
const createTime = "2026-12-01T10:00:00.123456Z";
const etag = '"16a1b2c3d4e5f6"';
const now = () => 1_000_000;

const desiredFor = (pr) =>
  desiredPreviewEnvironment({
    repository_id: repositoryId,
    pr_number: pr,
    head_sha: "a".repeat(40),
    head_ref: `feat/pr-${pr}`,
  });

const secretIdOf = (desired) => `${desired.environment_id}-database`;
// Secret Manager names the project by number in what it returns.
const secretName = (desired, parent = projectNumber) => `projects/${parent}/secrets/${secretIdOf(desired)}`;
const replication = () => ({ userManaged: { replicas: [{ location: "europe-west1" }] } });

/** The Alchemy row the per-PR stack writes for the database secret. */
const rowFor = (desired) => ({
  kind: "resource",
  resourceType: "GCP.SecretManager.Secret",
  fqn: logicalId,
  logicalId,
  instanceId: "stub-instance",
  providerVersion: 1,
  status: "created",
  downstream: [
    previewDatabaseSecretLogicalIds.accessors.api,
    previewDatabaseSecretLogicalIds.accessors.worker,
  ],
  bindings: [],
  props: { secretId: secretIdOf(desired), replication: replication() },
  attr: {
    name: secretName(desired),
    secretId: secretIdOf(desired),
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

/** The secret's metadata as Secret Manager returns it. */
const secretFor = (desired) => ({
  name: secretName(desired),
  replication: replication(),
  createTime,
  labels: {
    "alchemy-stack": stack.toLowerCase(),
    "alchemy-stage": desired.environment_id,
    "alchemy-id": logicalId.toLowerCase(),
  },
  etag,
});

/** Sandbox state and secrets by exact name, with a request log. */
const sandbox = () => {
  const objects = new Map();
  const secrets = new Map();
  const calls = [];
  const hooks = [];
  let generation = 100;
  const putObject = (key, body) => objects.set(key, { generation: String(++generation), body });
  const deploy = (desired) => {
    putObject(previewDatabaseSecretStateKey(desired.environment_id), rowFor(desired));
    secrets.set(secretIdOf(desired), secretFor(desired));
  };
  const handle = (url, options) => {
    if (options.method !== "GET" || options.body !== undefined) return Response.json({}, { status: 405 });
    if (url.origin === "https://storage.googleapis.com") {
      const listing = /^\/storage\/v1\/b\/([^/]+)\/o$/.exec(url.pathname);
      const media = /^\/storage\/v1\/b\/([^/]+)\/o\/([^/]+)$/.exec(url.pathname);
      if ((listing ?? media)?.[1] !== bucket) {
        return Response.json({ error: { code: 404, message: "No bucket" } }, { status: 404 });
      }
      if (listing) {
        const prefix = url.searchParams.get("prefix");
        const items = [...objects]
          .filter(([key]) => key.startsWith(prefix))
          .map(([name, { generation }]) => ({ name, generation }));
        return Response.json(items.length ? { items } : {});
      }
      const object = objects.get(decodeURIComponent(media[2]));
      if (!object || object.generation !== url.searchParams.get("generation")) {
        return Response.json({ error: { code: 404, message: "No such object" } }, { status: 404 });
      }
      return Response.json(structuredClone(object.body));
    }
    const match = /^\/v1\/projects\/deskohub-workspace-sandbox\/secrets\/([^/:]+)$/.exec(url.pathname);
    if (url.origin === "https://secretmanager.googleapis.com" && match && url.search === "") {
      const secret = secrets.get(decodeURIComponent(match[1]));
      return secret
        ? Response.json(structuredClone(secret))
        : Response.json(
            { error: { code: 404, status: "NOT_FOUND", message: `missing for ${accessToken}` } },
            { status: 404 }
          );
    }
    return Response.json({}, { status: 400 });
  };
  const request = async (input, options = {}) => {
    calls.push({ url: String(input), options });
    // Yield so concurrent calls overlap and hooks can move the state.
    await new Promise((resolve) => setTimeout(resolve, 1));
    const url = new URL(input);
    const response = handle(url, options);
    for (const hook of hooks) hook(url, options);
    return response;
  };
  return { objects, secrets, calls, hooks, putObject, deploy, request };
};


export { project, projectNumber, repositoryId, accessToken, bucket, stack, logicalId, createTime, etag, now, desiredFor, secretIdOf, secretName, replication, rowFor, secretFor, sandbox };
