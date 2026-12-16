// Feed request resolution, provider reads, the two real Alchemy HTTP clients
// and the post-deploy observation from one in-memory sandbox.
import assert from "node:assert/strict";
import { beforeRepository } from "../../../../.github/actions/workspace-backend-preview/provider-inventory.test-utils.mjs";
import { immutableRepository, registryKey } from "../../../../.github/actions/workspace-backend-preview/registry.test-utils.mjs";
import { previewRegistryLeaseKey } from "../../../../.github/actions/workspace-backend-preview/registry-state.mjs";
import { previewStateBucketCreation } from "../../../../.github/actions/workspace-backend-preview/preview-state-bucket.mjs";

const projectId = "deskohub-workspace-sandbox";
const projectNumber = "759037106024";
const parent = "projects/" + projectId + "/locations/europe-west1";
const project = { name: "projects/" + projectNumber, projectId, state: "ACTIVE" };
const bucket = {
  kind: "storage#bucket", projectNumber, id: "deskohub-workspace-sandbox-preview-environments-state",
  locationType: "region", ...previewStateBucketCreation().body,
};
const base = "/storage/v1/b/" + bucket.name;
const absent = () => Response.json({ error: {
  code: 404, status: "NOT_FOUND", message: "Synthetic resource not found.",
  errors: [{ reason: "notFound", domain: "global" }],
} }, { status: 404 });
const conflict = () => Response.json({error: {
  code: 409, status: "ALREADY_EXISTS", message: "synthetic-conflict",
}}, { status: 409 });

export const deployment = (suite, pr, fault = () => {}) => {
  const calls = [];
  const writes = [];
  const run = beforeRepository(suite, pr, {}, (url, init) => {
    const { host, pathname } = url;
    const method = init.method ?? "GET";
    const call = { host, method, pathname };
    calls.push(call);
    const result = fault(call, run, writes);
    if (result) return result;
    if (host === "cloudresourcemanager.googleapis.com" && pathname === "/v3/" + project.name) {
      assert.equal(method, "GET");
      return Response.json(project);
    }
    if (host === "storage.googleapis.com") {
      if (pathname === base && url.searchParams.get("projection") === "noAcl") {
        assert.equal(method, "GET");
        return Response.json(bucket);
      }
      if (pathname === base + "/iam") {
        assert.equal(method, "GET");
        return Response.json({ etag: "CAESAA==", version: 1 });
      }
      return storage(url, method, init);
    }
    if (host === "artifactregistry.googleapis.com") {
      const expected = immutableRepository(run.desired);
      if (pathname === "/v1/" + expected.name && method === "GET") return record ? Response.json(record) : absent();
      if (pathname === "/v1/" + expected.name + "/dockerImages" && method === "GET" && record) return Response.json({});
      const operation = parent + "/operations/registry-" + pr;
      if (pathname === "/v1/" + operation && method === "GET" && record) {
        return Response.json({ name: operation, done: true, response: {
          "@type": "type.googleapis.com/google.devtools.artifactregistry.v1.Repository", ...record,
        } });
      }
      assert.equal(pathname, "/v1/" + parent + "/repositories");
      assert.equal(method, "POST");
      assert.equal(url.searchParams.get("repositoryId"), run.desired.environment_id + "-images");
      assert.equal(new Headers(init.headers).get("authorization"), "Bearer sandbox-stub");
      writes.push("create");
      if (record) return conflict();
      const body = JSON.parse(init.body);
      const { name, createTime, ...properties } = expected;
      assert.deepEqual(body, { ...properties, cleanupPolicyDryRun: false });
      record = { name, createTime, ...body };
      return Response.json({ name: operation, done: false });
    }
  });
  let record;
  const row = registryKey(run.desired);
  const lease = previewRegistryLeaseKey(run.desired.environment_id);
  const { objects, putObject } = suite.registryState;
  function storage(url, method, init) {
    const path = url.pathname;
    const get = path.startsWith(base + "/o/");
    const name = get ? decodeURIComponent(path.slice(base.length + 3)) : url.searchParams.get("name");
    if (name !== row && name !== lease) return;
    const item = objects.get(name);
    const key = name === row ? "row" : "lease";
    const generation = url.searchParams.get("ifGenerationMatch");
    if (method === "GET") {
      if (!item) return absent();
      const version = url.searchParams.get("generation");
      if (version && item.generation !== version) return absent();
      if (generation && item.generation !== generation) return new Response(null, {status: 412});
      if (url.searchParams.get("alt") === "media") {
        return Response.json(item.body, { headers: { "x-goog-generation": item.generation } });
      }
      return Response.json({ name, bucket: bucket.name, generation: item.generation });
    }
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer sandbox-stub");
    assert.ok(generation);
    if ((item?.generation ?? "0") !== generation) return new Response(null, {status: 412});
    if (method === "DELETE") {
      assert.equal(name, lease);
      writes.push("release");
      objects.delete(name);
      return new Response(null, { status: 204 });
    }
    assert.equal(method, "POST");
    assert.equal(path, "/upload" + base + "/o");
    const content = JSON.parse(init.body);
    writes.push(key === "row" ? content.status : "lease");
    putObject(name, content);
    return Response.json({ name, bucket: bucket.name, generation: objects.get(name).generation });
  }
  return { ...run, calls, writes, row, leaseKey: lease, repository: () => structuredClone(record) };
};
