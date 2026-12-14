// Read-only image evidence for one PR's on-demand Workspace preview.
//
// `observePreviewImage` answers the `image` entry of a
// `PreviewEnvironmentObservation` for `planPreviewEnvironment`
// (packages/workspace-cloud-run/src/preview-environment-plan.mjs). It reads
// the dedicated sandbox repository through the OCI Distribution API that
// Artifact Registry serves, with GET requests only:
//
// 1. the manifest at the PR's exact `<environment ID>-<head SHA>` tag,
// 2. that manifest's image config blob (never a layer), and
// 3. the manifest at the same tag again, to confirm it did not move.
//
// It hashes every body it reads and accepts a body only when its sha256 matches
// the digest the registry and the manifest name for it. Ownership and commit
// come from the image config labels (`config.Labels`), never from the tag.
//
// Every failure is `unknown` with a fixed reason; a provider message can hold
// an origin or a credential, so none is ever returned. `absent` needs the
// registry's definitive `MANIFEST_UNKNOWN` answer for the tag.
import { createHash } from "node:crypto";
import { canonicalDesired } from "./inventory-scope.mjs";
import {
  previewEnvironmentImageRepository,
  previewEnvironmentLabels,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";

/** The only registry host and repository path this inventory reads. */
const registryHost = "europe-west1-docker.pkg.dev";
const repositoryPath =
  "deskohub-workspace-sandbox/workspace-preview-environments/backend";

const dockerManifest = "application/vnd.docker.distribution.manifest.v2+json";
const ociManifest = "application/vnd.oci.image.manifest.v1+json";
const dockerList = "application/vnd.docker.distribution.manifest.list.v2+json";
const ociIndex = "application/vnd.oci.image.index.v1+json";
const configTypes = {
  [dockerManifest]: "application/vnd.docker.container.image.v1+json",
  [ociManifest]: "application/vnd.oci.image.config.v1+json",
};
// Indexes are requested so the registry returns them rather than answering
// MANIFEST_UNKNOWN for a tag it holds in a type the client did not accept.
// They are then refused: an index names several images, not one.
const accept = [dockerManifest, ociManifest, dockerList, ociIndex].join(", ");

/** The OCI distribution spec's manifest limit; config gets the same bound. */
const maxManifestBytes = 4 * 1024 * 1024;
const maxConfigBytes = 4 * 1024 * 1024;
const maxErrorBytes = 64 * 1024;
const requestTimeoutMs = 30_000;

const digestPattern = /^sha256:[0-9a-f]{64}$/;
const tagPattern = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
// A bearer token is one visible-ASCII token; anything else is not sent.
const tokenPattern = /^[\x21-\x7e]{1,4096}$/;

const ownershipKeys = [
  previewEnvironmentLabels.environment,
  previewEnvironmentLabels.repository,
  previewEnvironmentLabels.pr,
];

const isObject = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const unknown = (reason) => ({ state: "unknown", reason });

/** A fixed reason, carried out of the reading steps. */
class Unknown extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}
const fail = (reason) => {
  throw new Unknown(reason);
};

/**
 * The desired tag and labels, only when `desired` is exactly what
 * `desiredPreviewEnvironment` derives from its own request fields and names
 * this inventory's fixed repository.
 */
const readDesired = (desired) => {
  const canonical = canonicalDesired(desired);
  if (
    !canonical ||
    canonical.resources.image_repository !== previewEnvironmentImageRepository ||
    previewEnvironmentImageRepository !== `${registryHost}/${repositoryPath}` ||
    !tagPattern.test(canonical.version.image_tag)
  ) {
    return undefined;
  }
  return {
    tag: canonical.version.image_tag,
    headSha: canonical.version.head_sha,
    labels: canonical.resources.labels,
  };
};

const registryUrl = (kind, reference) =>
  `https://${registryHost}/v2/${repositoryPath}/${kind}/${reference}`;

/** Reads at most `limit` bytes of a body, or fails. */
const readBounded = async (response, limit, reason) => {
  const declared = response.headers.get("content-length");
  if (declared !== null && !(/^[0-9]+$/.test(declared) && Number(declared) <= limit)) {
    await response.body?.cancel().catch(() => {});
    fail(reason);
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      fail(reason);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
};

const sha256Of = (bytes) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

const parseJson = (bytes, reason) => {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return fail(reason);
  }
};

const mediaTypeOf = (response) =>
  (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();

const get = async (request, url, accessToken, acceptHeader) => {
  let response;
  try {
    response = await request(url, {
      method: "GET",
      headers: { Accept: acceptHeader, Authorization: `Bearer ${accessToken}` },
      redirect: "error",
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
  } catch {
    fail("registry-unreadable");
  }
  if (!(response instanceof Response)) fail("registry-unreadable");
  if (response.redirected || (response.status >= 300 && response.status < 400)) {
    await response.body?.cancel().catch(() => {});
    fail("registry-redirect");
  }
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel().catch(() => {});
    fail("registry-unauthorized");
  }
  return response;
};

/**
 * Only the registry's own MANIFEST_UNKNOWN answer for the tag proves absence.
 * A missing repository, an unparseable body or any other error stays unknown.
 */
const notFoundReason = async (response) => {
  let errors;
  try {
    const body = await readBounded(response, maxErrorBytes, "registry-unreadable");
    errors = parseJson(body, "registry-unreadable")?.errors;
  } catch {
    return "registry-unreadable";
  }
  if (!Array.isArray(errors) || errors.length === 0) return "registry-unreadable";
  const codes = new Set(errors.map((error) => (isObject(error) ? error.code : undefined)));
  if (codes.size === 1 && codes.has("MANIFEST_UNKNOWN")) return "absent";
  if (codes.size === 1 && codes.has("NAME_UNKNOWN")) return "repository-unknown";
  return "registry-unreadable";
};

/** The manifest at the tag: its verified digest and config descriptor. */
const readManifest = async (request, tag, accessToken) => {
  const response = await get(request, registryUrl("manifests", tag), accessToken, accept);
  if (response.status === 404) {
    const reason = await notFoundReason(response);
    return reason === "absent" ? { absent: true } : fail(reason);
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    fail("registry-unreadable");
  }
  const mediaType = mediaTypeOf(response);
  if (mediaType === dockerList || mediaType === ociIndex) {
    await response.body?.cancel().catch(() => {});
    fail("manifest-unsupported");
  }
  if (!(mediaType in configTypes)) {
    await response.body?.cancel().catch(() => {});
    fail("manifest-malformed");
  }
  const bytes = await readBounded(response, maxManifestBytes, "manifest-too-large");
  const digest = sha256Of(bytes);
  // The registry must name the digest, and the body must hash to it.
  if (response.headers.get("docker-content-digest") !== digest) {
    fail("digest-mismatch");
  }
  const manifest = parseJson(bytes, "manifest-malformed");
  if (
    !isObject(manifest) ||
    manifest.schemaVersion !== 2 ||
    (manifest.mediaType !== undefined && manifest.mediaType !== mediaType)
  ) {
    fail("manifest-malformed");
  }
  if (Array.isArray(manifest.manifests)) fail("manifest-unsupported");
  const config = manifest.config;
  if (
    !isObject(config) ||
    config.mediaType !== configTypes[mediaType] ||
    typeof config.digest !== "string" ||
    !digestPattern.test(config.digest) ||
    !Number.isSafeInteger(config.size) ||
    config.size <= 0 ||
    config.size > maxConfigBytes ||
    !Array.isArray(manifest.layers) ||
    manifest.layers.length === 0 ||
    !manifest.layers.every(
      (layer) => isObject(layer) && typeof layer.digest === "string" && digestPattern.test(layer.digest)
    )
  ) {
    fail("manifest-malformed");
  }
  return { digest, config: { digest: config.digest, size: config.size } };
};

/** The config's labels, from a body that hashes to the manifest's descriptor. */
const readConfigLabels = async (request, descriptor, accessToken) => {
  const response = await get(
    request,
    registryUrl("blobs", descriptor.digest),
    accessToken,
    "application/octet-stream, application/json"
  );
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    fail("config-unreadable");
  }
  const bytes = await readBounded(response, descriptor.size, "config-mismatch");
  if (bytes.byteLength !== descriptor.size || sha256Of(bytes) !== descriptor.digest) {
    fail("config-mismatch");
  }
  const config = parseJson(bytes, "config-malformed");
  if (!isObject(config)) fail("config-malformed");
  const runtime = config.config;
  if (runtime !== undefined && runtime !== null && !isObject(runtime)) {
    fail("config-malformed");
  }
  const labels = runtime?.Labels;
  if (labels === undefined || labels === null) return {};
  if (!isObject(labels) || !Object.values(labels).every((value) => typeof value === "string")) {
    fail("config-malformed");
  }
  if (config.os !== "linux" || config.architecture !== "amd64") {
    fail("config-platform");
  }
  return labels;
};

/**
 * Observes one PR's image at its exact head. Resolves to Evidence:
 * - `present` with `{ tag, digest, labels }`, where `digest` is the verified
 *   manifest digest and `labels` holds only the four preview label keys;
 * - `absent` only on the registry's `MANIFEST_UNKNOWN` for the exact tag;
 * - `unknown` with a fixed reason otherwise, including an image whose labels
 *   name another environment (`image-foreign`) or another commit
 *   (`image-commit-mismatch`).
 * Never throws.
 * @param {{ desired: unknown, accessToken: unknown, request?: typeof fetch }} input
 * @returns {Promise<import("../../../packages/workspace-cloud-run/src/preview-environment-plan.mjs").Evidence>}
 */
export const observePreviewImage = async ({ desired, accessToken, request = fetch }) => {
  const scope = readDesired(desired);
  if (!scope) return unknown("desired-invalid");
  if (typeof accessToken !== "string" || !tokenPattern.test(accessToken)) {
    return unknown("credentials-missing");
  }
  if (typeof request !== "function") return unknown("registry-unreadable");
  try {
    const first = await readManifest(request, scope.tag, accessToken);
    if (first.absent) return { state: "absent" };
    const labels = await readConfigLabels(request, first.config, accessToken);
    // A tag can be pushed again while it is read; only an unchanged digest
    // across both manifest reads binds the config to the tag.
    const second = await readManifest(request, scope.tag, accessToken);
    if (second.absent || second.digest !== first.digest) {
      return unknown("tag-moving");
    }
    if (ownershipKeys.some((key) => labels[key] !== scope.labels[key])) {
      return unknown("image-foreign");
    }
    if (labels[previewEnvironmentLabels.commit] !== scope.headSha) {
      return unknown("image-commit-mismatch");
    }
    return {
      state: "present",
      value: {
        tag: scope.tag,
        digest: first.digest,
        labels: {
          ...Object.fromEntries(ownershipKeys.map((key) => [key, labels[key]])),
          [previewEnvironmentLabels.commit]: scope.headSha,
        },
      },
    };
  } catch (error) {
    return unknown(error instanceof Unknown ? error.reason : "registry-unreadable");
  }
};
