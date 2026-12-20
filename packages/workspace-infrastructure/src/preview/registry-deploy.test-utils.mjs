// Feed request resolution, provider reads, the two real Alchemy HTTP clients
// and the post-deploy observation from one in-memory sandbox.
import assert from "node:assert/strict";
import { beforeRepository } from "../../../../.github/actions/workspace-backend-preview/provider-inventory.test-utils.mjs";
import { immutableRepository, publishedCollection, registryKey } from "../../../../.github/actions/workspace-backend-preview/registry.test-utils.mjs";
import { approvalStorage } from "../../../../.github/actions/workspace-backend-preview/approval-storage.test-utils.mjs";
import { initializePreviewApprovals } from "../../../../.github/actions/workspace-backend-preview/initial-approval-record.mjs";
import { previewRegistryLeaseKey } from "../../../../.github/actions/workspace-backend-preview/registry-state.mjs";
import {
  base, bucket, projectId, projectNumber, setupResponse,
} from "../../../../.github/actions/workspace-backend-preview/sandbox-setup.test-utils.mjs";

const parent = "projects/" + projectId + "/locations/europe-west1";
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
    const setup = setupResponse(url, method);
    if (setup) return setup;
    if (host === "storage.googleapis.com") {
      return storage(url, method, init);
    }
    if (host === "artifactregistry.googleapis.com") {
      const expected = immutableRepository(run.desired);
      if (pathname === "/v1/" + expected.name && method === "GET") return record ? Response.json(record) : absent();
      if (method === "GET" && record && pathname.startsWith("/v1/" + expected.name + "/")) {
        const collection = publishedCollection(url, suite.repositories, suite.images);
        if (collection) return collection;
      }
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
      suite.repositories.set("/v1/" + name, record);
      return Response.json({ name: operation, done: false });
    }
  });
  suite.repositories.delete("/v1/" + immutableRepository(run.desired).name);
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

// Start before the first idle record exists. Keep historical versions
// separate from the live object that the ordinary claim path can replace.
export const firstBuild = (suite, pr, change = () => {}) => {
  const run = deployment(suite, pr);
  const { entry } = run.candidate;
  const { name, record } = entry;
  const bucketName = bucket.name;
  const path = base + "/o/" + encodeURIComponent(name);
  const original = run.options.request;
  const slot = { live: false, old: [], deleted: [], writes: [] };
  const request = async (input, init) => {
    const { host, pathname, searchParams } = new URL(input);
    if (host === "storage.googleapis.com") {
      const match = searchParams.get("ifGenerationMatch");
      if (pathname === base + "/o" && searchParams.get("prefix") === name) {
        assert.equal(init.method, "GET");
        const deleted = searchParams.get("softDeleted") === "true";
        assert.equal(deleted || searchParams.get("versions") === "true", true);
        if (deleted) change("history", run, slot);
        const versions = deleted ? slot.deleted : [...slot.old, ...(slot.live ? [entry.generation] : [])];
        return Response.json(versions.length ? { items: versions.map(generation => ({ name, bucket:bucketName, generation })) } : {});
      }
      if (pathname === path && !slot.live) return absent();
      if (pathname === path && searchParams.get("alt") === "media") change("readback", run, slot);
      if (init.method === "POST" && searchParams.get("name") === name && match === "0") {
        assert.equal(pathname, "/upload" + base + "/o");
        const incoming = await new Response(init.body).json();
        slot.writes.push(incoming);
        assert.deepEqual(incoming, record);
        const before = change("commit", run, slot);
        if (before) return before;
        if (slot.live) return new Response(null, { status: 412 });
        slot.live = true;
        entry.generation = String(9000 + pr);
        entry.record = incoming;
        const generation = entry.generation;
        const after = change("committed", run, slot);
        return after ?? Response.json({ name, bucket: bucketName, generation });
      }
    }
    return original(input, init);
  };
  const options = { ...run.options, request };
  return { ...run, options, slot };
};

// Every PR sees the same conditional approval record. Operator creation,
// a protected replacement, and ordinary build reads use different callers.
export const reviewedBuilds = (suite, numbers) => {
  const key = "preview-approvals/v1/1015951989.json";
  const record = approvalStorage({ bucket: bucket.name, key });
  const path = base + "/o/" + encodeURIComponent(key);
  const runs = numbers.map((number) => {
    const run = firstBuild(suite, number);
    const { request, approvalAccessToken } = run.options;
    const review = { state: "approved", user: { type: "User", id: 11 },
      environments: [{ name: "workspace-backend-preview", id: 33 }] };
    const writer = "synthetic-approval-writer";
    const dispatch = (role) => async (input, init) => {
      const url = new URL(input);
      const { pathname, searchParams, host } = url;
      if (host === "api.github.com" && pathname.endsWith("/approvals")) return Response.json([review]);
      if (host === "storage.googleapis.com") {
        const token = new Headers(init.headers).get("authorization");
        const listing = pathname === base + "/o" && (role === "owner" || searchParams.get("prefix") === key);
        if (listing || pathname === path) {
          assert.equal(init.method, "GET");
          if (role !== "owner") assert.equal(token, "Bearer " + (role === "writer" ? writer : approvalAccessToken));
          return listing ? record.listing(url) : record.object(url);
        }
        if (pathname === "/upload" + base + "/o" && searchParams.get("name") === key) {
          assert.equal(init.method, "POST");
          assert.equal(role, searchParams.get("ifGenerationMatch") === "0" ? "owner" : "writer");
          if (role === "writer") assert.equal(token, "Bearer " + writer);
          return record.upload(url, init);
        }
        if (pathname === base && (token === "Bearer " + writer || token === "Bearer " + approvalAccessToken)) {
          return Response.json({ name: bucket.name, projectNumber });
        }
      }
      return request(input, init);
    };
    const options = { ...run.options, request: dispatch("reader") };
    const reviewed = (proposal) => {
      review.comment = JSON.parse(proposal.output).comment;
      return { ...options, approvalWriterToken: writer, request: dispatch("writer"), output: proposal.output };
    };
    const setup = () => initializePreviewApprovals({
      operatorAccessToken: options.sandboxAccessToken, request: dispatch("owner"),
    });
    return { ...run, options, reviewed, setup };
  });
  suite.approvals.length = 0;
  return { runs, record };
};
