import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import {
  observePreviewImageRepository,
  previewImageRepositoryCreation,
  verifyPreviewRegistry,
} from "./registry-policy.mjs";

// A synthetic Artifact Registry API. Every value is a stub; nothing here
// reaches a real registry.
const accessToken = "stub-access-token";
const repositoryId = 1015951989;
const name =
  "projects/deskohub-workspace-sandbox/locations/europe-west1/repositories/workspace-preview-environments";
const url = `https://artifactregistry.googleapis.com/v1/${name}`;
const sha = (char) => char.repeat(40);
const desiredFor = (prNumber = 42, headSha = sha("a")) =>
  desiredPreviewEnvironment({
    repository_id: repositoryId,
    pr_number: prNumber,
    head_sha: headSha,
    head_ref: `feat/pr-${prNumber}`,
  });

const policy = (overrides = {}) => ({
  name,
  format: "DOCKER",
  mode: "STANDARD_REPOSITORY",
  registryUri: "europe-west1-docker.pkg.dev/deskohub-workspace-sandbox/workspace-preview-environments",
  dockerConfig: { immutableTags: true },
  labels: { owner: "workspace" },
  createTime: "2026-12-01T00:00:00Z",
  updateTime: "2026-12-01T00:00:00Z",
  sizeBytes: "1024",
  ...overrides,
});

const notFound = { error: { code: 404, message: "Repository not found.", status: "NOT_FOUND" } };

const json = (status, body, headers = {}) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

/** Serves `respond()` at the repository URL and records every request. */
const api = (respond = () => json(200, policy())) => {
  const calls = [];
  const request = async (target, init) => {
    calls.push({ url: String(target), init });
    if (String(target) !== url) return json(404, { error: { code: 404 } });
    return respond();
  };
  return { request, calls };
};

const verify = (request, desired = desiredFor(), token = accessToken) =>
  verifyPreviewRegistry({ desired, accessToken: token, request });

const assertOneSafeRead = (calls) => {
  assert.equal(calls.length, 1);
  const [{ url: target, init }] = calls;
  assert.equal(target, url, "the token goes only to the fixed repository");
  assert.equal(init.method, "GET");
  assert.equal(init.redirect, "error");
  assert.ok(init.signal instanceof AbortSignal, "the read has a timeout");
  assert.equal(init.headers.Authorization, `Bearer ${accessToken}`);
  assert.equal(init.body, undefined);
};

describe("verifyPreviewRegistry", () => {
  test("accepts the exact standard Docker repository with immutable tags", async () => {
    const { request, calls } = api();
    assert.equal(await verify(request), true);
    assertOneSafeRead(calls);
  });

  test("accepts a response without the output-only registry URI", async () => {
    const { request } = api(() => json(200, policy({ registryUri: undefined })));
    assert.equal(await verify(request), true);
  });

  test("refuses mutable or unstated tag policy", async () => {
    for (const dockerConfig of [
      { immutableTags: false },
      { immutableTags: "true" },
      {},
      null,
      undefined,
      [],
    ]) {
      const { request } = api(() => json(200, policy({ dockerConfig })));
      assert.equal(await verify(request), false, JSON.stringify(dockerConfig));
    }
  });

  test("refuses another project, location, repository or the pilot repository", async () => {
    for (const other of [
      "projects/deskohub-workspace-production/locations/europe-west1/repositories/workspace-preview-environments",
      "projects/759037106024/locations/europe-west1/repositories/workspace-preview-environments",
      "projects/deskohub-workspace-sandbox/locations/us-central1/repositories/workspace-preview-environments",
      "projects/deskohub-workspace-sandbox/locations/europe-west1/repositories/workspace-backend-preview",
      `${name}/`,
      `${name}-other`,
      name.toUpperCase(),
    ]) {
      const { request } = api(() => json(200, policy({ name: other })));
      assert.equal(await verify(request), false, other);
    }
    const pilotUri = api(() =>
      json(200, policy({ registryUri: "europe-west1-docker.pkg.dev/deskohub-workspace-sandbox/workspace-backend-preview" }))
    );
    assert.equal(await verify(pilotUri.request), false);
  });

  test("refuses another format or mode", async () => {
    for (const overrides of [
      { format: "MAVEN" },
      { format: "docker" },
      { format: undefined },
      { mode: "REMOTE_REPOSITORY" },
      { mode: "VIRTUAL_REPOSITORY" },
      { mode: "MODE_UNSPECIFIED" },
      { mode: undefined },
      { remoteRepositoryConfig: {} },
      { virtualRepositoryConfig: { upstreamPolicies: [] } },
    ]) {
      const { request } = api(() => json(200, policy(overrides)));
      assert.equal(await verify(request), false, JSON.stringify(overrides));
    }
  });

  test("refuses a repository Google affirms is absent", async () => {
    const { request } = api(() => json(404, notFound));
    assert.equal(await verify(request), false);
  });

  test("refuses an absent, unauthorized or failing repository read", async () => {
    for (const status of [404, 401, 403, 429, 500, 503, 204]) {
      const { request } = api(() => json(status, status === 204 ? "" : { error: { code: status } }));
      assert.equal(await verify(request), false, String(status));
    }
  });

  test("refuses a malformed or oversized policy", async () => {
    for (const body of ["", "not json", "null", "[]", '"DOCKER"', "￾{"]) {
      const { request } = api(() => json(200, body));
      assert.equal(await verify(request), false, body);
    }
    const invalidUtf8 = api(() => new Response(new Uint8Array([0x7b, 0xff, 0x7d]), { status: 200 }));
    assert.equal(await verify(invalidUtf8.request), false);
    const declared = api(() =>
      json(200, policy(), { "content-length": String(1024 * 1024) })
    );
    assert.equal(await verify(declared.request), false);
    const padded = api(() => json(200, policy({ description: "x".repeat(300 * 1024) })));
    assert.equal(await verify(padded.request), false);
  });

  test("refuses redirects, failed transports and non-Response answers", async () => {
    const redirect = api(() =>
      new Response(null, { status: 302, headers: { location: "https://attacker.example/" } })
    );
    assert.equal(await verify(redirect.request), false);
    assertOneSafeRead(redirect.calls);

    const followed = api(() => {
      const response = json(200, policy());
      Object.defineProperty(response, "redirected", { value: true });
      return response;
    });
    assert.equal(await verify(followed.request), false);

    const thrown = api(() => {
      throw new TypeError(`fetch failed for ${url} with ${accessToken}`);
    });
    assert.equal(await verify(thrown.request), false);

    for (const answer of [undefined, null, { status: 200, json: async () => policy() }]) {
      const { request } = api(() => answer);
      assert.equal(await verify(request), false);
    }
  });

  test("never reads without a valid desired environment, token or transport", async () => {
    const valid = desiredFor();
    const tampered = structuredClone(valid);
    tampered.resources.image_repository =
      "europe-west1-docker.pkg.dev/deskohub-workspace-sandbox/workspace-backend-preview/backend";
    const crossed = structuredClone(valid);
    crossed.resources.pr_number = "43";
    for (const desired of [undefined, null, {}, "desired", tampered, crossed]) {
      const { request, calls } = api();
      assert.equal(await verifyPreviewRegistry({ desired, accessToken, request }), false);
      assert.equal(calls.length, 0);
    }
    for (const token of [undefined, "", 42, "bad token", "a\nb", "x".repeat(4097)]) {
      const { request, calls } = api();
      assert.equal(await verifyPreviewRegistry({ desired: valid, accessToken: token, request }), false);
      assert.equal(calls.length, 0);
    }
    for (const request of [undefined, null, "fetch", {}]) {
      assert.equal(await verifyPreviewRegistry({ desired: valid, accessToken, request }), false);
    }
    for (const input of [undefined, null, 42]) {
      assert.equal(await verifyPreviewRegistry(input), false);
    }
    const hostile = {
      get desired() {
        throw new Error(accessToken);
      },
    };
    assert.equal(await verifyPreviewRegistry(hostile), false);
  });

  test("answers concurrent PRs independently from the one shared repository", async () => {
    const { request, calls } = api();
    const results = await Promise.all([
      verify(request, desiredFor(42, sha("a"))),
      verify(request, desiredFor(43, sha("b"))),
      verify(request, desiredFor(42, sha("c"))),
    ]);
    assert.deepEqual(results, [true, true, true]);
    assert.equal(calls.length, 3);
    for (const call of calls) assert.equal(call.url, url);

    let reads = 0;
    const flipping = api(() =>
      json(200, policy({ dockerConfig: { immutableTags: reads++ === 0 } }))
    );
    const [first, second] = await Promise.all([
      verify(flipping.request, desiredFor(42)),
      verify(flipping.request, desiredFor(43)),
    ]);
    assert.deepEqual([first, second], [true, false]);
  });

  test("resolves strictly to a boolean", async () => {
    const { request } = api(() => json(200, { ...policy(), dockerConfig: { immutableTags: 1 } }));
    const result = await verify(request);
    assert.equal(typeof result, "boolean");
    assert.equal(result, false);
  });
});

describe("observePreviewImageRepository", () => {
  const observe = (request, token = accessToken) => observePreviewImageRepository({ accessToken: token, request });

  test("reports the exact immutable repository as present after one safe read", async () => {
    const { request, calls } = api();
    assert.equal(await observe(request), "present");
    assertOneSafeRead(calls);
    const withoutUri = api(() => json(200, policy({ registryUri: undefined })));
    assert.equal(await observe(withoutUri.request), "present");
  });

  test("reports absent only for Google's own NOT_FOUND", async () => {
    const { request, calls } = api(() => json(404, notFound));
    assert.equal(await observe(request), "absent");
    assertOneSafeRead(calls);
    for (const body of [
      { error: { code: 404 } },
      { error: { code: 404, status: "PERMISSION_DENIED" } },
      { error: { code: "404", status: "NOT_FOUND" } },
      { error: { code: 403, status: "NOT_FOUND" } },
      "",
      "not found",
      "null",
    ]) {
      const other = api(() => json(404, body));
      assert.equal(await observe(other.request), "unknown", JSON.stringify(body));
    }
    const oversized = api(() => json(404, { ...notFound, padding: "x".repeat(300 * 1024) }));
    assert.equal(await observe(oversized.request), "unknown");
    const followed = api(() => {
      const response = json(404, notFound);
      Object.defineProperty(response, "redirected", { value: true });
      return response;
    });
    assert.equal(await observe(followed.request), "unknown");
  });

  test("reports a repository with any other configuration as unknown", async () => {
    for (const overrides of [
      { dockerConfig: { immutableTags: false } },
      { dockerConfig: undefined },
      { name: `${name}-other` },
      { format: "MAVEN" },
      { mode: "REMOTE_REPOSITORY" },
      { virtualRepositoryConfig: {} },
      { registryUri: "europe-west1-docker.pkg.dev/deskohub-workspace-sandbox/other" },
    ]) {
      const { request } = api(() => json(200, policy(overrides)));
      assert.equal(await observe(request), "unknown", JSON.stringify(overrides));
    }
  });

  test("reports failed, redirected or malformed reads as unknown", async () => {
    for (const status of [401, 403, 429, 500, 503, 204, 302]) {
      const { request } = api(() => json(status, status === 204 ? "" : { error: { code: status } }));
      assert.equal(await observe(request), "unknown", String(status));
    }
    for (const body of ["", "not json", "null", "[]"]) {
      const { request } = api(() => json(200, body));
      assert.equal(await observe(request), "unknown", body);
    }
    const thrown = api(() => {
      throw new TypeError("fetch failed");
    });
    assert.equal(await observe(thrown.request), "unknown");
    for (const answer of [undefined, null, { status: 404, json: async () => notFound }]) {
      const { request } = api(() => answer);
      assert.equal(await observe(request), "unknown");
    }
  });

  test("never reads without explicit valid input and an injected transport", async () => {
    for (const token of [undefined, "", 42, "bad token", "a\nb", "x".repeat(4097)]) {
      const { request, calls } = api();
      assert.equal(await observePreviewImageRepository({ accessToken: token, request }), "unknown");
      assert.equal(calls.length, 0);
    }
    for (const request of [undefined, null, "fetch", {}]) {
      assert.equal(await observePreviewImageRepository({ accessToken, request }), "unknown");
    }
    const { request, calls } = api();
    for (const input of [undefined, null, 42, [], {}, { accessToken }, { request }, { accessToken, request, extra: 1 }]) {
      assert.equal(await observePreviewImageRepository(input), "unknown");
    }
    assert.equal(calls.length, 0);
    const hostile = {
      request,
      get accessToken() {
        throw new Error(accessToken);
      },
    };
    assert.equal(await observePreviewImageRepository(hostile), "unknown");
    assert.equal(calls.length, 0);
  });
});

describe("previewImageRepositoryCreation", () => {
  test("describes the dedicated immutable Docker repository create request", () => {
    assert.deepEqual(previewImageRepositoryCreation(), {
      url:
        "https://artifactregistry.googleapis.com/v1/projects/deskohub-workspace-sandbox/locations/europe-west1/repositories?repositoryId=workspace-preview-environments",
      body: { format: "DOCKER", mode: "STANDARD_REPOSITORY", dockerConfig: { immutableTags: true } },
    });
  });

  test("returns a fresh value that a caller's mutation cannot change", () => {
    const first = previewImageRepositoryCreation();
    first.url = "https://attacker.example/";
    first.body.mode = "REMOTE_REPOSITORY";
    first.body.dockerConfig.immutableTags = false;
    first.body.labels = { extra: "grant" };
    const second = previewImageRepositoryCreation();
    assert.notEqual(second, first);
    assert.equal(second.url.startsWith("https://artifactregistry.googleapis.com/v1/"), true);
    assert.deepEqual(second.body, {
      format: "DOCKER",
      mode: "STANDARD_REPOSITORY",
      dockerConfig: { immutableTags: true },
    });
  });

  test("describes the repository the observation accepts as present", async () => {
    const { url: createUrl, body } = previewImageRepositoryCreation();
    const created = new URL(createUrl);
    const createdName = `${created.pathname.slice("/v1/".length)}/${created.searchParams.get("repositoryId")}`;
    assert.equal(createdName, name);
    const { request } = api(() => json(200, { ...body, name }));
    assert.equal(await observePreviewImageRepository({ accessToken, request }), "present");
  });
});
