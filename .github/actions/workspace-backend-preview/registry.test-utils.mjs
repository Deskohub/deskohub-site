import { createHash } from "node:crypto";
import { previewEnvironmentLabels } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";

const base = "https://europe-west1-docker.pkg.dev/v2/deskohub-workspace-sandbox/workspace-preview-environments/backend";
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
 * A registry that serves `tags` (tag -> image or a response factory) and the
 * configs of those images. Records every request it receives.
 */
const registry = (tags) => {
  const calls = [];
  const blobs = new Map();
  for (const entry of Object.values(tags)) {
    for (const item of [entry].flat()) {
      if (item?.config) blobs.set(digestOf(item.config), item.config);
    }
  }
  const reads = new Map();
  const request = async (url, init) => {
    calls.push({ url: String(url), init });
    const path = String(url).slice(base.length);
    const manifestMatch = /^\/manifests\/(.+)$/.exec(path);
    if (String(url).startsWith(base) && manifestMatch) {
      const tag = manifestMatch[1];
      const count = reads.get(tag) ?? 0;
      reads.set(tag, count + 1);
      const entry = tags[tag];
      // An array serves one entry per read, to model a tag pushed again.
      const item = Array.isArray(entry) ? entry[Math.min(count, entry.length - 1)] : entry;
      if (item === undefined) {
        return json(404, { errors: [{ code: "MANIFEST_UNKNOWN", message: "manifest unknown" }] });
      }
      return typeof item === "function" ? item() : manifestResponse(item);
    }
    const blobMatch = /^\/blobs\/(sha256:[0-9a-f]{64})$/.exec(path);
    if (String(url).startsWith(base) && blobMatch && blobs.has(blobMatch[1])) {
      return new Response(blobs.get(blobMatch[1]), {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    }
    return json(404, { errors: [{ code: "BLOB_UNKNOWN" }] });
  };
  return { request, calls };
};

export { base, dockerManifest, ociManifest, dockerConfig, ociConfig, digestOf, labelsFor, image, json, manifestResponse, registry };
