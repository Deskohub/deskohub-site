import { createHash } from "node:crypto";
import { previewEnvironmentLabels, previewRegistryStack } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { previewRegistryStateKey } from "./registry-state.mjs";

// Each PR has its own repository, `<environment ID>-images`, holding one
// `backend` package. The fake derives it from the tag the way a real push to
// the PR's repository would place it, independent of the code under test.
const host = "https://europe-west1-docker.pkg.dev/v2/deskohub-workspace-sandbox";
const environmentIdOfTag = (tag) => /^(wp-[0-9a-f]{6}-[1-9][0-9]{0,8})-[0-9a-f]{40}$/.exec(tag)?.[1];
/** The OCI Distribution base URL of one PR's backend image. */
const repositoryBase = (environmentId) => `${host}/${environmentId}-images/backend`;
const repositoryPattern = new RegExp(
  `^${host.replace(/[.\/]/g, "\\$&")}/(wp-[0-9a-f]{6}-[1-9][0-9]{0,8})-images/backend(/.*)$`
);
const dockerManifest = "application/vnd.docker.distribution.manifest.v2+json";
const ociManifest = "application/vnd.oci.image.manifest.v1+json";
const dockerConfig = "application/vnd.docker.container.image.v1+json";
const ociConfig = "application/vnd.oci.image.config.v1+json";

const digestOf = (text) =>
  `sha256:${createHash("sha256").update(text).digest("hex")}`;

const labelsFor = (desired, commit = desired.version.head_sha) => ({
  ...desired.resources.labels,
  [previewEnvironmentLabels.commit]: commit,
});

export const registryKey = (desired) => previewRegistryStateKey(desired.environment_id);

export const registryStateRead = (url) =>
  url.hostname === "storage.googleapis.com" &&
  (url.searchParams.get("prefix") ?? decodeURIComponent(url.pathname.split("/o/")[1] ?? "")).startsWith(previewRegistryStack + "/");

// Keep the expected labels independent of both the declaration and reader.
export const immutableRepository = (desired) => ({
  name: "projects/deskohub-workspace-sandbox/locations/europe-west1/repositories/" + desired.environment_id + "-images",
  format: "DOCKER", mode: "STANDARD_REPOSITORY", dockerConfig: { immutableTags: true },
  labels: {
    ...desired.resources.labels,
    "alchemy-stack": "deskohubworkspacepreviewregistry",
    "alchemy-stage": desired.environment_id,
    "alchemy-id": "previewimagerepository",
  },
  createTime: "2026-12-01T10:00:00Z",
});

// A Docker image can have several tags. Derive both lists from the
// manifests the synthetic repository received, including prior heads.
export function imageCollections(repo, images) {
  const groups = new Map();
  const tags = [];
  for (const { tag, digest } of images) {
    if (!groups.has(digest)) groups.set(digest, []);
    groups.get(digest).push(tag);
    tags.push({ name: repo.packageName + "/tags/" + tag, version: repo.packageName + "/versions/" + digest });
  }
  const dockerImages = [...groups].map(([digest, names]) => ({
    name: repo.name + "/dockerImages/backend@" + digest,
    uri: repo.image + "@" + digest, tags: names,
  }));
  return { dockerImages, tags };
}

export function publishedCollection(url, repositories, images) {
  const parts = /^(.*)\/(dockerImages|packages\/backend\/tags)$/.exec(url.pathname);
  const repository = parts && repositories.get(parts[1]);
  if (!repository) return;
  const environment = repository.labels["alchemy-stage"];
  const repo = {
    name: repository.name, image: "europe-west1-docker.pkg.dev/deskohub-workspace-sandbox/" + environment + "-images/backend",
    packageName: repository.name + "/packages/backend",
  };
  const entries = Object.entries(images)
    .filter(([tag]) => environmentIdOfTag(tag) === environment)
    .map(([tag, artifact]) => ({ tag, digest: digestOf(artifact.manifest) }));
  const key = parts[2] === "dockerImages" ? "dockerImages" : "tags";
  return Response.json({ [key]: imageCollections(repo, entries)[key] });
}

/** An image config and the manifest that names it. */
const image = ({
  labels,
  manifestType = dockerManifest,
  configType = manifestType === dockerManifest ? dockerConfig : ociConfig,
  architecture = "amd64",
  os = "linux",
  extra = {},
} = {}) => {
  const config = JSON.stringify({
    architecture,
    os,
    config: labels === undefined ? {} : { Labels: labels },
    rootfs: { type: "layers", diff_ids: [digestOf("layer")] },
  });
  const manifest = JSON.stringify({
    schemaVersion: 2,
    mediaType: manifestType,
    config: {
      mediaType: configType,
      digest: digestOf(config),
      size: Buffer.byteLength(config),
    },
    layers: [
      {
        mediaType: "application/vnd.docker.image.rootfs.diff.tar.gzip",
        digest: digestOf("layer"),
        size: 5,
      },
    ],
    ...extra,
  });
  return { config, manifest, manifestType };
};

const json = (status, body, headers = {}) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

const manifestResponse = ({ manifest, manifestType }, headers = {}) =>
  new Response(manifest, {
    status: 200,
    headers: {
      "content-type": manifestType,
      "docker-content-digest": digestOf(manifest),
      ...headers,
    },
  });

/**
 * A registry that serves `tags` (tag -> image or a response factory) from the
 * repository of the PR each tag names, and the configs of those images from
 * that same repository only. Every other well-formed preview repository is
 * empty; any other path is unknown. Records every request it receives.
 */
const registry = (tags) => {
  const calls = [];
  const repositories = new Map();
  for (const [tag, entry] of Object.entries(tags)) {
    const environmentId = environmentIdOfTag(tag);
    if (!environmentId) throw new Error(`Not a preview image tag: ${tag}`);
    const repository = repositories.get(environmentId) ?? { tags: new Map(), blobs: new Map() };
    repositories.set(environmentId, repository);
    repository.tags.set(tag, entry);
    for (const item of [entry].flat()) {
      if (item?.config) repository.blobs.set(digestOf(item.config), item.config);
    }
  }
  const reads = new Map();
  const request = async (url, init) => {
    calls.push({ url: String(url), init });
    const match = repositoryPattern.exec(String(url));
    if (!match) return json(404, { errors: [{ code: "NAME_UNKNOWN" }] });
    const [, environmentId, path] = match;
    const repository = repositories.get(environmentId) ?? { tags: new Map(), blobs: new Map() };
    const manifestMatch = /^\/manifests\/(.+)$/.exec(path);
    if (manifestMatch) {
      const tag = manifestMatch[1];
      const key = `${environmentId}/${tag}`;
      const count = reads.get(key) ?? 0;
      reads.set(key, count + 1);
      const entry = repository.tags.get(tag);
      // An array serves one entry per read, to model a tag pushed again.
      const item = Array.isArray(entry) ? entry[Math.min(count, entry.length - 1)] : entry;
      if (item === undefined) {
        return json(404, { errors: [{ code: "MANIFEST_UNKNOWN", message: "manifest unknown" }] });
      }
      return typeof item === "function" ? item() : manifestResponse(item);
    }
    const blobMatch = /^\/blobs\/(sha256:[0-9a-f]{64})$/.exec(path);
    if (blobMatch && repository.blobs.has(blobMatch[1])) {
      return new Response(repository.blobs.get(blobMatch[1]), {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    }
    return json(404, { errors: [{ code: "BLOB_UNKNOWN" }] });
  };
  return { request, calls };
};

export { repositoryBase, dockerManifest, ociManifest, dockerConfig, ociConfig, digestOf, labelsFor, image, json, manifestResponse, registry };
