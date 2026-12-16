import assert from "node:assert/strict";
import { test } from "node:test";
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { observeImageTags } from "./image-tags.mjs";

// A synthetic Artifact Registry tags listing. Nothing here reaches a provider.
const accessToken = "stub-access-token";
const packageName =
  "projects/deskohub-workspace-sandbox/locations/europe-west1/repositories/workspace-preview-environments/packages/backend";
const endpoint = `https://artifactregistry.googleapis.com/v1/${packageName}/tags`;
const sha = (char) => char.repeat(40);
const digest = (char) => char.repeat(64);
const desiredFor = (prNumber = 12, headSha = sha("a")) =>
  desiredPreviewEnvironment({
    repository_id: 1015951989,
    pr_number: prNumber,
    head_sha: headSha,
    head_ref: `feat/pr-${prNumber}`,
  });
const idOf = (prNumber) => desiredFor(prNumber).resources.environment_id;
const tagItem = (tag, char = "1", separator = ":") => ({
  name: `${packageName}/tags/${tag}`,
  version: `${packageName}/versions/sha256${separator}${digest(char)}`,
});

/** Serves `pages` in order, recording every call and the peak in-flight count. */
const listing = (pages) => {
  const calls = [];
  const state = { inFlight: 0, peak: 0 };
  const request = async (url, init) => {
    calls.push({ url: new URL(url), init });
    state.inFlight++;
    state.peak = Math.max(state.peak, state.inFlight);
    await new Promise((resolve) => setTimeout(resolve, 1));
    state.inFlight--;
    const index = calls.length - 1;
    const page = pages[index];
    if (page instanceof Response) return page;
    const body = { ...page };
    if (index < pages.length - 1) body.nextPageToken = `page-${index + 1}`;
    return Response.json(body);
  };
  return { request, calls, state };
};

const observe = (desired, request, token = accessToken) =>
  observeImageTags({ desired, accessToken: token, request });

test("reads every page of the fixed tags collection with a strict read-only request", async () => {
  const desired = desiredFor();
  const id = idOf(12);
  const { request, calls, state } = listing([
    { tags: [tagItem(`${id}-${sha("b")}`, "2"), tagItem("unrelated")] },
    {},
    { tags: [tagItem(desired.version.image_tag, "1", "%3A"), tagItem(`${idOf(123)}-${sha("c")}`)] },
  ]);

  assert.deepEqual(await observe(desired, request), {
    state: "present",
    value: {
      sharedDigest: true,
      tags: [
        { tag: desired.version.image_tag, digest: `sha256:${digest("1")}` },
        { tag: `${id}-${sha("b")}`, digest: `sha256:${digest("2")}` },
      ],
    },
  });
  assert.equal(calls.length, 3);
  assert.equal(state.peak, 1, "pages are read one at a time");
  calls.forEach(({ url, init }, index) => {
    assert.equal(url.origin + url.pathname, endpoint);
    assert.deepEqual(url.searchParams.getAll("fields"), ["tags(name,version),nextPageToken"]);
    assert.deepEqual(url.searchParams.getAll("pageToken"), index === 0 ? [] : [`page-${index}`]);
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal(init.body, undefined);
    assert.equal(init.headers.Authorization, `Bearer ${accessToken}`);
    assert.ok(init.signal instanceof AbortSignal);
  });
});

test("a complete listing without the PR's prefix is absent, whatever siblings hold", async () => {
  const neighbours = [
    tagItem(`${idOf(1)}-${sha("a")}`),
    tagItem(`${idOf(123)}-${sha("a")}`),
    tagItem(`${idOf(12)}${sha("a")}`),
    tagItem(`pr-12-${sha("a")}-1-1`),
    tagItem(`x${idOf(12)}-${sha("a")}`),
  ];
  assert.deepEqual(await observe(desiredFor(12), listing([{ tags: neighbours }]).request), { state: "absent" });
  assert.deepEqual(await observe(desiredFor(12), listing([{}]).request), { state: "absent" });
});

test("sibling PRs observed concurrently through one transport stay independent", async () => {
  const pages = [
    { tags: [tagItem(`${idOf(12)}-${sha("a")}`, "a")] },
    { tags: [tagItem(`${idOf(123)}-${sha("b")}`, "b")] },
  ];
  const served = [];
  const request = async (url, init) => {
    const token = new URL(url).searchParams.get("pageToken");
    served.push(token);
    await new Promise((resolve) => setTimeout(resolve, served.length % 2 ? 3 : 1));
    return token === null ? Response.json({ ...pages[0], nextPageToken: "next" }) : Response.json(pages[1]);
  };
  const [first, second, third] = await Promise.all([
    observe(desiredFor(12), request),
    observe(desiredFor(123), request),
    observe(desiredFor(1), request),
  ]);
  assert.deepEqual(first.value.tags.map(({ tag }) => tag), [`${idOf(12)}-${sha("a")}`]);
  assert.deepEqual(second.value.tags.map(({ tag }) => tag), [`${idOf(123)}-${sha("b")}`]);
  assert.equal(first.value.sharedDigest, false);
  assert.equal(second.value.sharedDigest, false);
  assert.deepEqual(third, { state: "absent" });
  assert.equal(served.length, 6);
});

test("distinguishes a shared digest on a later page from two tags in the same preview", async () => {
  const own = tagItem(desiredFor().version.image_tag);
  const old = tagItem(desiredFor(12, sha("b")).version.image_tag);
  for (const [other, shared] of [[old, false], [tagItem("stable"), true], [tagItem(desiredFor(123).version.image_tag), true]]) {
    const { request } = listing([{ tags: [own] }, { tags: [other] }]);
    const evidence = await observe(desiredFor(), request);
    assert.equal(evidence.value.sharedDigest, shared);
  }
});

test("duplicate, malformed or foreign tags make the whole answer unknown", async () => {
  const own = `${idOf(12)}-${sha("a")}`;
  const foreignPackage = packageName.replace("/backend", "/other");
  for (const [items, reason] of [
    [[tagItem("unrelated"), tagItem("unrelated", "2")], "tag-duplicate"],
    [[tagItem(own), tagItem(own)], "tag-duplicate"],
    [[{ name: tagItem(own).name }], "tag-malformed"],
    [[{ ...tagItem(own), extra: "x" }], "tag-malformed"],
    [[{ ...tagItem(own), version: 1 }], "tag-malformed"],
    [[{ ...tagItem(own), name: `${foreignPackage}/tags/${own}` }], "tag-malformed"],
    [[{ ...tagItem(own), version: `${foreignPackage}/versions/sha256:${digest("1")}` }], "tag-malformed"],
    [[{ ...tagItem(own), name: `${packageName}/tags/${own}/x` }], "tag-malformed"],
    [[{ ...tagItem(own), name: `${packageName}/tags/${own}%2Fx` }], "tag-malformed"],
    [[{ ...tagItem(own), name: `${packageName}/tags/` }], "tag-malformed"],
    [[{ ...tagItem(own), version: `${packageName}/versions/sha256:${"A".repeat(64)}` }], "tag-malformed"],
    [[{ ...tagItem(own), version: `${packageName}/versions/sha256:${digest("1").slice(1)}` }], "tag-malformed"],
    [[{ ...tagItem(own), version: `${packageName}/versions/sha512:${digest("1")}` }], "tag-malformed"],
    [[{ ...tagItem(own), version: `${packageName}/versions/sha256%253A${digest("1")}` }], "tag-malformed"],
  ]) {
    const evidence = await observe(desiredFor(12), listing([{ tags: [tagItem("first")] }, { tags: items }]).request);
    assert.deepEqual(evidence, { state: "unknown", reason }, JSON.stringify(items));
  }
});

test("a 404, provider error or partial listing is unknown, never absent", async () => {
  for (const reply of [
    new Response(null, { status: 404 }),
    Response.json({ error: { code: 404 } }, { status: 404 }),
    new Response(null, { status: 403 }),
    Response.json({ tags: null }),
    Response.json({ error: {} }),
    new Response("not json"),
  ]) {
    const { request } = listing([{ tags: [] }, reply]);
    const evidence = await observe(desiredFor(12), request);
    assert.equal(evidence.state, "unknown");
  }
  const leaked = await observe(desiredFor(12), () => { throw new Error(accessToken); });
  assert.equal(leaked.state, "unknown");
  assert.ok(!JSON.stringify(leaked).includes(accessToken));
});

test("refuses non-canonical input before any request", async () => {
  const desired = desiredFor(12);
  let calls = 0;
  const request = () => { calls++; return Response.json({}); };
  for (const [input, reason] of [
    [{ desired: { ...desired, resources: { ...desired.resources, environment_id: idOf(13) } }, accessToken, request }, "desired-invalid"],
    [{ desired: { ...desired, resources: { ...desired.resources, image_repository: "example.invalid/x" } }, accessToken, request }, "desired-invalid"],
    [{ desired: undefined, accessToken, request }, "desired-invalid"],
    [{ desired, accessToken: "bad token", request }, "credentials-invalid"],
    [{ desired, accessToken: undefined, request }, "credentials-invalid"],
    [{ desired, accessToken, request: undefined }, "tags-unreadable"],
  ]) {
    assert.deepEqual(await observeImageTags(input), { state: "unknown", reason });
  }
  assert.deepEqual(await observeImageTags(undefined), { state: "unknown", reason: "desired-invalid" });
  assert.equal(calls, 0);
});
