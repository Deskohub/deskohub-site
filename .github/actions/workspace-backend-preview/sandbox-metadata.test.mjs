import assert from "node:assert/strict";
import { test } from "node:test";
import {
  desiredPreviewEnvironment,
  previewImageRegistry,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { sandboxMetadata } from "./sandbox-metadata.mjs";

const url = "https://secretmanager.googleapis.com/v1/projects/deskohub-workspace-sandbox/secrets";
const accessToken = "synthetic-token";
const list = async (request, overrides = {}) => {
  const results = [];
  for await (const item of sandboxMetadata({
    request, accessToken, collection: "secrets", ...overrides,
  })) results.push(item);
  return results;
};

test("only fixed sandbox collections and metadata fields can be requested", async () => {
  let calls = 0;
  for (const change of [
    { images: true }, { collection: "tags", images: true }, { collection: "services", images: "false" },
    { collection: "versions" }, { collection: "__proto__" }, { collection: ["accounts"] },
    { collection: "secrets(name),payload(data)" }, { accessToken: "bad token" }, { request: undefined },
  ]) await assert.rejects(list(() => { calls++; }, change));
  assert.equal(calls, 0);
  const reads = [];
  await list((input) => {
    reads.push(new URL(input));
    return Response.json({});
  }, { url: "https://example.invalid/", fields: "*" });
  assert.equal(reads.length, 1);
  assert.equal(reads[0].origin + reads[0].pathname, url);
  assert.equal(reads[0].searchParams.get("fields"), "secrets(name),nextPageToken");
});

test("uses opaque pagination tokens only as data on the same endpoint", async () => {
  const token = "page&fields=*&a=+/==";
  const reads = [];
  const result = await list((input, init) => {
    reads.push([new URL(input), init]);
    if (reads.length === 1) return Response.json({ nextPageToken: token });
    return Response.json({ secrets: [{ name: "example" }] });
  });
  assert.deepEqual(result, [{ name: "example" }]);
  assert.equal(reads.length, 2);
  assert.equal(reads[1][0].searchParams.get("pageToken"), token);
  for (const [endpoint, init] of reads) {
    assert.equal(endpoint.origin + endpoint.pathname, url);
    assert.deepEqual(endpoint.searchParams.getAll("fields"), ["secrets(name),nextPageToken"]);
    assert.equal(init.redirect, "error");
    assert.equal(init.method, "GET");
    assert.equal(init.body, undefined);
    assert.equal(init.headers.Authorization, "Bearer " + accessToken);
    assert.ok(init.signal instanceof AbortSignal);
  }
  assert.deepEqual(await list(() => Response.json({})), []);
});

test("a partial listing, invalid response or provider error cannot establish absence", async () => {
  const redirected = Response.json({});
  Object.defineProperty(redirected, "redirected", { value: true });
  for (const reply of [
    redirected, null, new Response(null, { status: 404 }), new Response(null, { status: 403 }),
    new Response(new Uint8Array([255])), new Response(" ".repeat(1024 * 1024) + "{}"),
    ...[[], null, { error: {} }, { accounts: [] }, { secrets: null }, { secrets: [false] },
      { secrets: Array(101).fill({}) }, { nextPageToken: 1 }, { nextPageToken: "bad\n" },
    ].map((value) => Response.json(value)),
  ]) {
    let calls = 0;
    await assert.rejects(list(() => ++calls === 1 ? Response.json({ nextPageToken: "next" }) : reply));
    assert.equal(calls, 2);
  }
  await assert.rejects(list(() => { throw new Error(accessToken); }), (error) => !String(error).includes(accessToken));
});

test("repeated cursors and unbounded scans stop without returning a partial list", async () => {
  for (const repeated of [true, false]) {
    let calls = 0;
    await assert.rejects(list(() => {
      calls++;
      return Response.json({ nextPageToken: repeated ? "same" : String(calls) });
    }));
    assert.equal(calls, repeated ? 2 : 50);
  }
});

const desiredFor = (prNumber) => desiredPreviewEnvironment({
  repository_id: 1015951989, pr_number: prNumber, head_sha: "a".repeat(40), head_ref: `feat/pr-${prNumber}`,
});

test("image collections read only the canonical desired PR's own repository", async () => {
  for (const prNumber of [1, 12, 123]) {
    const desired = desiredFor(prNumber);
    const registry = previewImageRegistry(desired.environment_id);
    for (const [collection, path, fields] of [
      ["tags", `${registry.packageName}/tags`, "tags(name,version),nextPageToken"],
      ["dockerImages", `${registry.name}/dockerImages`, "dockerImages(name,uri,tags),nextPageToken"],
    ]) {
      const reads = [];
      await list((input) => {
        reads.push(new URL(input));
        return Response.json({});
      }, { collection, desired, url: "https://example.invalid/" });
      assert.equal(reads.length, 1);
      assert.equal(reads[0].origin + reads[0].pathname, `https://artifactregistry.googleapis.com/v1/${path}`);
      assert.equal(reads[0].searchParams.get("fields"), fields);
    }
  }
});

test("image collections refuse a missing or noncanonical desired environment before any request", async () => {
  const desired = desiredFor(12);
  let calls = 0;
  const request = () => { calls++; return Response.json({}); };
  for (const collection of ["tags", "dockerImages"]) {
    for (const change of [
      {},
      { desired: undefined },
      { desired: { ...desired, environment_id: desiredFor(13).environment_id } },
      { desired: { ...desired, resources: { ...desired.resources, image_repository: "example.invalid/x" } } },
      { desired, images: true },
    ]) await assert.rejects(list(request, { collection, ...change }));
  }
  await assert.rejects(list(request, { desired }));
  assert.equal(calls, 0);
});
