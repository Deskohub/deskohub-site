import assert from "node:assert/strict";
import { repositoryBase, dockerManifest, ociManifest, dockerConfig, ociConfig, digestOf, labelsFor, image, json, manifestResponse, registry } from "./registry.test-utils.mjs";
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
const desiredFor = (prNumber = 42, headSha = sha("a")) =>
  desiredPreviewEnvironment({
    repository_id: repositoryId,
    pr_number: prNumber,
    head_sha: headSha,
    head_ref: `feat/pr-${prNumber}`,
  });

const observe = (desired, request, token = accessToken) =>
  observePreviewImage({ desired, accessToken: token, request });

// The PR's own repository, spelled out rather than taken from the code under
// test: `<host>/v2/<sandbox project>/<environment ID>-images/backend`.
const ownBase = (desired) =>
  `https://europe-west1-docker.pkg.dev/v2/deskohub-workspace-sandbox/${desired.environment_id}-images/backend`;
const sharedBase =
  "https://europe-west1-docker.pkg.dev/v2/deskohub-workspace-sandbox/workspace-preview-environments/backend";

const assertReadOnly = (calls, desired) => {
  const base = ownBase(desired);
  for (const { url, init } of calls) {
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.Authorization, `Bearer ${accessToken}`);
    assert.ok(url.startsWith(`${base}/`), "only the PR's own repository is read");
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
      {
        ...desired,
        resources: {
          ...desired.resources,
          image_repository: "europe-west1-docker.pkg.dev/deskohub-workspace-sandbox/workspace-preview-environments/backend",
        },
      },
      { ...desired, resources: { ...desired.resources, image_repository: desiredFor(43).resources.image_repository } },
      {
        ...desired,
        resources: {
          ...desired.resources,
          image_repository: desired.resources.image_repository.replace("deskohub-workspace-sandbox", "deskohub-workspace-production"),
        },
      },
      {
        ...desired,
        resources: {
          ...desired.resources,
          image_repository: desired.resources.image_repository.replace("europe-west1", "us-central1"),
        },
      },
      { ...desired, environment_id: "wp-zzzzzz-42" },
      { ...desired, version: { ...desired.version, image_tag: `${desired.version.image_tag}/../x` } },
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
        reason: "credentials-invalid",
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

  test("reads each PR's image from its own repository only", async () => {
    const desired = desiredFor(42);
    const served = image({ labels: labelsFor(desired) });
    const { request, calls } = registry({ [desired.version.image_tag]: served });
    assert.equal((await observe(desired, request)).state, "present");
    assert.deepEqual(
      calls.map(({ url }) => url),
      [
        `${ownBase(desired)}/manifests/${desired.version.image_tag}`,
        `${ownBase(desired)}/blobs/${digestOf(served.config)}`,
        `${ownBase(desired)}/manifests/${desired.version.image_tag}`,
      ]
    );
  });

  test("never falls back to the shared repository or another PR's repository", async () => {
    const desired = desiredFor(42);
    const other = desiredFor(43);
    const served = image({ labels: labelsFor(desired) });
    const calls = [];
    // The exact tag exists, but only outside the PR's own repository.
    const elsewhere = [sharedBase, ownBase(other)];
    const request = async (url, init) => {
      calls.push({ url: String(url), init });
      if (elsewhere.some((base) => String(url).startsWith(`${base}/manifests/`))) {
        return manifestResponse(served);
      }
      return json(404, { errors: [{ code: "MANIFEST_UNKNOWN" }] });
    };
    assert.deepEqual(await observe(desired, request), { state: "absent" });
    assert.equal(calls.length, 1);
    assertReadOnly(calls, desired);
  });

  test("keeps an unknown repository unknown rather than absent", async () => {
    const desired = desiredFor(42);
    const request = async () => json(404, { errors: [{ code: "NAME_UNKNOWN" }] });
    assert.deepEqual(await observe(desired, request), {
      state: "unknown",
      reason: "repository-unknown",
    });
  });

  test("keeps two PRs at the same head apart when only one is updated", async () => {
    const head = sha("a");
    const next = sha("c");
    const one = desiredFor(42, head);
    const two = desiredFor(43, head);
    const oneNext = desiredFor(42, next);
    assert.notEqual(ownBase(one), ownBase(two));
    assert.equal(ownBase(one), ownBase(oneNext));

    const images = {
      [one.version.image_tag]: image({ labels: labelsFor(one) }),
      [two.version.image_tag]: image({ labels: labelsFor(two) }),
    };
    const before = registry(images);
    const [first, second] = await Promise.all([observe(one, before.request), observe(two, before.request)]);
    assert.equal(first.state, "present");
    assert.equal(second.state, "present");
    assert.notEqual(first.value.digest, second.value.digest);
    assert.equal(first.value.labels[previewEnvironmentLabels.commit], head);
    assert.equal(second.value.labels[previewEnvironmentLabels.commit], head);
    assertReadOnly(before.calls.filter(({ url }) => url.startsWith(`${ownBase(one)}/`)), one);
    assertReadOnly(before.calls.filter(({ url }) => !url.startsWith(`${ownBase(one)}/`)), two);
    // The synthetic registry holds each tag in its own PR's repository only.
    const crossed = await before.request(`${ownBase(one)}/manifests/${two.version.image_tag}`, {});
    assert.equal(crossed.status, 404);
    assert.equal((await crossed.json()).errors[0].code, "MANIFEST_UNKNOWN");

    // PR 42 moves to a new head; PR 43 stays where it was.
    const after = registry({ ...images, [oneNext.version.image_tag]: image({ labels: labelsFor(oneNext) }) });
    const [updated, unchanged, absent] = await Promise.all([
      observe(oneNext, after.request),
      observe(two, after.request),
      observe(desiredFor(43, next), after.request),
    ]);
    assert.equal(updated.state, "present");
    assert.equal(updated.value.tag, oneNext.version.image_tag);
    assert.equal(updated.value.labels[previewEnvironmentLabels.commit], next);
    assert.deepEqual(unchanged, second);
    assert.deepEqual(absent, { state: "absent" });
  });

  test("refuses another PR's image pushed into this PR's repository under this tag", async () => {
    const one = desiredFor(42, sha("a"));
    const two = desiredFor(43, sha("a"));
    const { request, calls } = registry({ [one.version.image_tag]: image({ labels: labelsFor(two) }) });
    assert.deepEqual(await observe(one, request), { state: "unknown", reason: "image-foreign" });
    assertReadOnly(calls, one);
  });
});
