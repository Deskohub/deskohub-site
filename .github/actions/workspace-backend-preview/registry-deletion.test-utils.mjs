import {
  desiredPreviewEnvironment,
  previewImageRegistry,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { immutableRepository } from "./registry.test-utils.mjs";

// A synthetic sandbox: one PR's Artifact Registry repository, its listings,
// the regional Cloud Run listings and the repository delete operation.
// Every value is a stub; nothing here reaches Google.
export const accessToken = "stub-access-token";
export const api = "https://artifactregistry.googleapis.com/v1";
const run = "https://run.googleapis.com/v2/projects/deskohub-workspace-sandbox/locations/europe-west1";
export const location = "projects/deskohub-workspace-sandbox/locations/europe-west1";
export const operationName = `${location}/operations/op-1`;
export const emptyResponse = { "@type": "type.googleapis.com/google.protobuf.Empty" };

export const sha = (char) => char.repeat(40);
export const digest = (char) => `sha256:${char.repeat(64)}`;
export const desiredFor = (prNumber = 12, headSha = sha("a")) =>
  desiredPreviewEnvironment({
    repository_id: 1015951989,
    pr_number: prNumber,
    head_sha: headSha,
    head_ref: `feat/pr-${prNumber}`,
  });

export const desired = desiredFor(12);
export const registry = previewImageRegistry(desired.environment_id);
export const headTag = desired.version.image_tag;
export const headDigest = digest("1");
export const created = immutableRepository(desired).createTime;
export const repositoryUrl = `${api}/${registry.name}`;

export const operation = (fields = {}) => ({ name: operationName, ...fields });
export const done = (fields = {}) => operation({ done: true, response: emptyResponse, ...fields });
export const notFound = () =>
  Response.json({ error: { code: 404, status: "NOT_FOUND", message: "Repository not found" } }, { status: 404 });

export const service = (serviceId, images) => ({
  name: `${location}/services/${serviceId}`,
  template: { containers: images.map((image) => ({ image })) },
});
export const revision = (serviceId, revisionId, images) => ({
  name: `${location}/services/${serviceId}/revisions/${revisionId}`,
  containers: images.map((image) => ({ image })),
});

const imageItem = ({ tag, digest: value }) => ({
  name: `${registry.name}/dockerImages/backend@${value}`,
  uri: `${registry.image}@${value}`,
  tags: [tag],
});
const tagItem = ({ tag, digest: value }) => ({
  name: `${registry.packageName}/tags/${tag}`,
  version: `${registry.packageName}/versions/${value}`,
});

/**
 * Serves the PR's repository as `state` describes it and records every
 * request. `intercept(call, state, calls)` may answer or change `state`
 * first. The DELETE removes the repository; `deleteReply` and `polls`
 * shape the operation answers. Any other request throws.
 */
export const sandbox = ({ intercept, ...overrides } = {}) => {
  const state = {
    repository: immutableRepository(desired),
    images: [{ tag: headTag, digest: headDigest }],
    tags: undefined,
    services: [],
    revisions: [],
    deleteReply: () => Response.json(operation({ done: false })),
    polls: [() => Response.json(done())],
    ...overrides,
  };
  const calls = [];
  const route = ({ method, url }) => {
    const path = url.origin + url.pathname;
    if (method === "GET" && path === repositoryUrl && url.search === "") {
      return state.repository ? Response.json(state.repository) : notFound();
    }
    if (method === "DELETE" && path === repositoryUrl && url.search === "") {
      state.repository = undefined;
      state.images = [];
      return state.deleteReply();
    }
    if (method === "GET" && path === `${repositoryUrl}/dockerImages`) {
      return state.repository ? Response.json({ dockerImages: state.images.map(imageItem) }) : notFound();
    }
    if (method === "GET" && path === `${api}/${registry.packageName}/tags`) {
      return state.repository ? Response.json({ tags: (state.tags ?? state.images).map(tagItem) }) : notFound();
    }
    if (method === "GET" && path === `${run}/services`) return Response.json({ services: state.services });
    if (method === "GET" && path === `${run}/services/-/revisions`) return Response.json({ revisions: state.revisions });
    if (method === "GET" && path === `${api}/${operationName}` && url.search === "") {
      const next = state.polls.shift();
      if (!next) throw new Error("unexpected poll");
      return next();
    }
    throw new Error(`unexpected ${method} ${path}`);
  };
  const request = async (input, init) => {
    const call = { method: init?.method, url: new URL(input), init };
    calls.push(call);
    return (await intercept?.(call, state, calls)) ?? route(call);
  };
  return { request, calls, state };
};

export const isRepositoryRead = ({ method, url }) => method === "GET" && url.origin + url.pathname === repositoryUrl;
export const isImagesRead = ({ method, url }) =>
  method === "GET" && url.origin + url.pathname === `${repositoryUrl}/dockerImages`;
export const isRunRead = ({ url }) => url.hostname === "run.googleapis.com";
export const isDelete = ({ method }) => method === "DELETE";
export const isPoll = ({ url }) => url.pathname === `/v1/${operationName}`;
