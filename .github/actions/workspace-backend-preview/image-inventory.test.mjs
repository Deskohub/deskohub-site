import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, test } from "node:test";
import {
  desiredPreviewEnvironment,
  previewEnvironmentLabels,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { observePreviewImage } from "./image-inventory.mjs";

// A synthetic Artifact Registry. Every value is a stub; nothing here reaches
// a real registry.
const accessToken = "stub-access-token";
const repositoryId = 1015951989;
const sha = (char) => char.repeat(40);
const base = "https://europe-west1-docker.pkg.dev/v2/deskohub-workspace-sandbox/workspace-preview-environments/backend";
const dockerManifest = "application/vnd.docker.distribution.manifest.v2+json";
const ociManifest = "application/vnd.oci.image.manifest.v1+json";
const dockerConfig = "application/vnd.docker.container.image.v1+json";
const ociConfig = "application/vnd.oci.image.config.v1+json";

const desiredFor = (prNumber = 42, headSha = sha("a")) =>
  desiredPreviewEnvironment({
    repository_id: repositoryId,
    pr_number: prNumber,
    head_sha: headSha,
    head_ref: `feat/pr-${prNumber}`,
  });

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

const observe = (desired, request, token = accessToken) =>
  observePreviewImage({ desired, accessToken: token, request });

const assertReadOnly = (calls, desired) => {
  for (const { url, init } of calls) {
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.Authorization, `Bearer ${accessToken}`);
    assert.ok(url.startsWith(`${base}/`), "only the dedicated repository is read");
  }
  const blobUrls = calls.filter(({ url }) => url.includes("/blobs/"));
  assert.ok(blobUrls.length <= 1, "only the config blob is read, never a layer");
  assert.ok(!calls.some(({ url }) => url.includes(digestOf("layer"))));
  for (const { url } of calls.filter(({ url }) => url.includes("/manifests/"))) {
    assert.equal(url, `${base}/manifests/${desired.version.image_tag}`);
  }
};

describe("observePreviewImage", () => {
  test("verifies the exact tag, digest, ownership and commit of a Docker image", async () => {
    const desired = desiredFor();
    const served = image({
      labels: { ...labelsFor(desired), "org.example.secret-ish": "do-not-copy" },
    });
    const { request, calls } = registry({ [desired.version.image_tag]: served });

    const evidence = await observe(desired, request);

    assert.deepEqual(evidence, {
      state: "present",
      value: {
        tag: desired.version.image_tag,
        digest: digestOf(served.manifest),
        labels: labelsFor(desired),
      },
    });
    assertReadOnly(calls, desired);
    assert.equal(calls.length, 3, "manifest, config, manifest again");
  });

  test("accepts an OCI image manifest and config", async () => {
    const desired = desiredFor();
    const served = image({ labels: labelsFor(desired), manifestType: ociManifest });
    const { request } = registry({ [desired.version.image_tag]: served });
    const evidence = await observe(desired, request);
    assert.equal(evidence.state, "present");
    assert.equal(evidence.value.digest, digestOf(served.manifest));
  });

  test("reports absence only on MANIFEST_UNKNOWN for the exact tag", async () => {
    const desired = desiredFor();
    const { request, calls } = registry({});
    assert.deepEqual(await observe(desired, request), { state: "absent" });
    assert.equal(calls.length, 1);
    assertReadOnly(calls, desired);
  });

  test("keeps other not-found answers unknown", async () => {
    const desired = desiredFor();
    const cases = [
      [{ errors: [{ code: "NAME_UNKNOWN" }] }, "repository-unknown"],
      [{ errors: [{ code: "MANIFEST_UNKNOWN" }, { code: "DENIED" }] }, "registry-unreadable"],
      [{ errors: [] }, "registry-unreadable"],
      ["<html>not found</html>", "registry-unreadable"],
      [{}, "registry-unreadable"],
    ];
    for (const [body, reason] of cases) {
      const { request } = registry({ [desired.version.image_tag]: () => json(404, body) });
      assert.deepEqual(await observe(desired, request), { state: "unknown", reason });
    }
  });

  test("never follows a redirect and maps provider failures to fixed reasons", async () => {
    const desired = desiredFor();
    const cases = [
      [() => new Response(null, { status: 307, headers: { location: "https://elsewhere.example/x" } }), "registry-redirect"],
      [() => json(401, { errors: [{ code: "UNAUTHORIZED", message: accessToken }] }), "registry-unauthorized"],
      [() => json(403, { errors: [{ code: "DENIED" }] }), "registry-unauthorized"],
      [() => json(500, { errors: [{ code: "UNKNOWN", message: "https://internal.example" }] }), "registry-unreadable"],
      [() => json(429, {}), "registry-unreadable"],
      [() => { throw new TypeError(`fetch failed for ${accessToken}`); }, "registry-unreadable"],
      [() => "not a response", "registry-unreadable"],
    ];
    for (const [respond, reason] of cases) {
      const { request } = registry({ [desired.version.image_tag]: respond });
      const evidence = await observe(desired, request);
      assert.deepEqual(evidence, { state: "unknown", reason });
      assert.ok(!JSON.stringify(evidence).includes(accessToken));
    }
  });

  test("refuses a manifest whose bytes do not match the registry digest", async () => {
    const desired = desiredFor();
    const served = image({ labels: labelsFor(desired) });
    const cases = [
      { "docker-content-digest": digestOf("other") },
      { "docker-content-digest": "" },
    ];
    for (const headers of cases) {
      const { request } = registry({
        [desired.version.image_tag]: () => manifestResponse(served, headers),
      });
      assert.deepEqual(await observe(desired, request), {
        state: "unknown",
        reason: "digest-mismatch",
      });
    }
    const { request } = registry({
      [desired.version.image_tag]: () => {
        const response = manifestResponse(served);
        response.headers.delete("docker-content-digest");
        return response;
      },
    });
    assert.deepEqual(await observe(desired, request), {
      state: "unknown",
      reason: "digest-mismatch",
    });
  });

  test("refuses malformed, unsupported and oversized manifests", async () => {
    const desired = desiredFor();
    const labels = labelsFor(desired);
    const raw = (body, type = dockerManifest, headers = {}) => () =>
      new Response(body, {
        status: 200,
        headers: { "content-type": type, "docker-content-digest": digestOf(body), ...headers },
      });
    const cases = [
      [raw("{not json"), "manifest-malformed"],
      [raw(JSON.stringify({ schemaVersion: 1 })), "manifest-malformed"],
      [raw("[]"), "manifest-malformed"],
      [raw("{}", "text/plain"), "manifest-malformed"],
      [raw(JSON.stringify({ schemaVersion: 2, manifests: [] }), "application/vnd.oci.image.index.v1+json"), "manifest-unsupported"],
      [raw(JSON.stringify({ schemaVersion: 2, manifests: [] }), "application/vnd.docker.distribution.manifest.list.v2+json"), "manifest-unsupported"],
      [() => manifestResponse(image({ labels, extra: { mediaType: ociManifest } })), "manifest-malformed"],
      [() => manifestResponse(image({ labels, configType: ociConfig })), "manifest-malformed"],
      [() => manifestResponse(image({ labels, extra: { layers: [] } })), "manifest-malformed"],
      [() => manifestResponse(image({ labels, extra: { layers: [{ digest: "sha256:short" }] } })), "manifest-malformed"],
      [() => manifestResponse(image({ labels, extra: { config: { mediaType: dockerConfig, digest: digestOf("x"), size: 5 * 1024 * 1024 } } })), "manifest-malformed"],
      [() => manifestResponse(image({ labels, extra: { config: { mediaType: dockerConfig, digest: "md5:abc", size: 1 } } })), "manifest-malformed"],
      [raw("{}", dockerManifest, { "content-length": String(5 * 1024 * 1024) }), "manifest-too-large"],
      [raw(" ".repeat(4 * 1024 * 1024 + 1)), "manifest-too-large"],
    ];
    for (const [respond, reason] of cases) {
      const { request, calls } = registry({ [desired.version.image_tag]: respond });
      assert.deepEqual(await observe(desired, request), { state: "unknown", reason });
      assert.ok(!calls.some(({ url }) => url.includes("/blobs/")), reason);
    }
  });

  test("refuses a config that does not match its descriptor or cannot be read", async () => {
    const desired = desiredFor();
    const served = image({ labels: labelsFor(desired) });
    const blob = (response) => async (url) => {
      if (String(url).includes("/blobs/")) return response();
      return manifestResponse(served);
    };
    const cases = [
      [() => new Response(served.config.replace("linux", "LINUX")), "config-mismatch"],
      [() => new Response(`${served.config} `), "config-mismatch"],
      [() => new Response(served.config.slice(1)), "config-mismatch"],
      [() => new Response(null, { status: 307, headers: { location: "https://storage.example/blob" } }), "registry-redirect"],
      [() => json(404, { errors: [{ code: "BLOB_UNKNOWN" }] }), "config-unreadable"],
      [() => json(403, {}), "registry-unauthorized"],
    ];
    for (const [respond, reason] of cases) {
      assert.deepEqual(await observe(desired, blob(respond)), { state: "unknown", reason });
    }
    // A config that hashes correctly but is not an image config.
    const bad = (config) => {
      const manifest = JSON.stringify({
        schemaVersion: 2,
        mediaType: dockerManifest,
        config: { mediaType: dockerConfig, digest: digestOf(config), size: Buffer.byteLength(config) },
        layers: [{ digest: digestOf("layer") }],
      });
      return async (url) =>
        String(url).includes("/blobs/")
          ? new Response(config)
          : manifestResponse({ manifest, manifestType: dockerManifest });
    };
    for (const config of ["[]", "not json", '{"config":[]}', '{"config":{"Labels":{"a":1}}}', '{"config":{"Labels":[]}}']) {
      assert.deepEqual(await observe(desired, bad(config)), {
        state: "unknown",
        reason: "config-malformed",
      });
    }
  });

  test("refuses a correctly labelled image for a different platform", async () => {
    const desired = desiredFor();
    for (const platform of [{ architecture: "arm64" }, { os: "windows" }]) {
      const wrong = image({ labels: labelsFor(desired), ...platform });
      const { request } = registry({ [desired.version.image_tag]: [wrong] });
      assert.deepEqual(await observe(desired, request), {
        state: "unknown",
        reason: "config-platform",
      });
    }
  });

  test("reports another PR's or an unlabelled image as foreign", async () => {
    const desired = desiredFor(42);
    const other = desiredFor(43);
    const cases = [
      labelsFor(other, desired.version.head_sha),
      { ...labelsFor(desired), [previewEnvironmentLabels.pr]: "43" },
      { ...labelsFor(desired), [previewEnvironmentLabels.repository]: "1" },
      { [previewEnvironmentLabels.commit]: desired.version.head_sha },
      undefined,
    ];
    for (const labels of cases) {
      const { request } = registry({ [desired.version.image_tag]: image({ labels }) });
      assert.deepEqual(await observe(desired, request), {
        state: "unknown",
        reason: "image-foreign",
      });
    }
  });

  test("reports a commit label other than the exact head as a mismatch", async () => {
    const desired = desiredFor(42, sha("a"));
    for (const commit of [sha("b"), sha("a").slice(0, 12), undefined]) {
      const labels = labelsFor(desired, commit);
      if (commit === undefined) delete labels[previewEnvironmentLabels.commit];
      const { request } = registry({ [desired.version.image_tag]: image({ labels }) });
      assert.deepEqual(await observe(desired, request), {
        state: "unknown",
        reason: "image-commit-mismatch",
      });
    }
  });

  test("never reads a stale head's or another PR's tag", async () => {
    const desired = desiredFor(42, sha("b"));
    const stale = desiredFor(42, sha("a"));
    const other = desiredFor(43, sha("b"));
    const { request, calls } = registry({
      [stale.version.image_tag]: image({ labels: labelsFor(stale) }),
      [other.version.image_tag]: image({ labels: labelsFor(other) }),
    });
    assert.deepEqual(await observe(desired, request), { state: "absent" });
    assertReadOnly(calls, desired);
  });

  test("refuses a tag that moves while it is read", async () => {
    const desired = desiredFor();
    const first = image({ labels: labelsFor(desired) });
    const second = image({ labels: { ...labelsFor(desired), rebuilt: "yes" } });
    for (const sequence of [[first, second], [first, undefined]]) {
      const { request } = registry({ [desired.version.image_tag]: sequence });
      assert.deepEqual(await observe(desired, request), {
        state: "unknown",
        reason: "tag-moving",
      });
    }
  });

  test("refuses a drifted desired environment without reading the registry", async () => {
    const desired = desiredFor();
    const drift = [
      desiredPreviewEnvironment({
        repository_id: 7,
        pr_number: 42,
        head_sha: sha("a"),
        head_ref: "feat/pr-42",
      }),
      undefined,
      null,
      {},
      { ...desired, resources: { ...desired.resources, image_repository: "evil.example/backend" } },
      { ...desired, version: { ...desired.version, image_tag: desiredFor(43).version.image_tag } },
      { ...desired, resources: { ...desired.resources, labels: desiredFor(43).resources.labels } },
      { ...desired, environment_id: desiredFor(43).environment_id },
      { ...desired, version: { ...desired.version, head_sha: "A".repeat(40) } },
      { ...desired, extra: true },
    ];
    for (const value of drift) {
      const { request, calls } = registry({});
      assert.deepEqual(await observe(value, request), {
        state: "unknown",
        reason: "desired-invalid",
      });
      assert.equal(calls.length, 0);
    }
  });

  test("refuses a missing or unsafe token without reading the registry", async () => {
    const desired = desiredFor();
    for (const token of [undefined, "", "line\nbreak", "with space", 42]) {
      const { request, calls } = registry({});
      assert.deepEqual(await observePreviewImage({ desired, accessToken: token, request }), {
        state: "unknown",
        reason: "credentials-missing",
      });
      assert.equal(calls.length, 0);
    }
  });

  test("observes concurrent PRs independently", async () => {
    const one = desiredFor(42, sha("a"));
    const two = desiredFor(43, sha("a"));
    const { request } = registry({
      [one.version.image_tag]: image({ labels: labelsFor(one) }),
      // PR 43's tag holds PR 42's image: same SHA, wrong owner.
      [two.version.image_tag]: image({ labels: labelsFor(one) }),
    });
    const [first, second] = await Promise.all([
      observe(one, request),
      observe(two, request),
    ]);
    assert.equal(first.state, "present");
    assert.equal(first.value.tag, one.version.image_tag);
    assert.deepEqual(second, { state: "unknown", reason: "image-foreign" });
  });
});
