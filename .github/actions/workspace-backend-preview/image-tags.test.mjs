import assert from "node:assert/strict";
import { test } from "node:test";
import {
  desiredPreviewEnvironment,
  previewImageRegistry,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { observeRepositoryImages } from "./image-tags.mjs";

// Synthetic Artifact Registry listings. Nothing here reaches a provider.
const accessToken = "stub-access-token";
const api = "https://artifactregistry.googleapis.com/v1";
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
const registryOf = (prNumber = 12) => previewImageRegistry(idOf(prNumber));
const headTag = (prNumber = 12, char = "a") => `${idOf(prNumber)}-${sha(char)}`;
const tagItem = (tag, char = "1", { separator = ":", prNumber = 12 } = {}) => {
  const { packageName } = registryOf(prNumber);
  return {
    name: `${packageName}/tags/${tag}`,
    version: `${packageName}/versions/sha256${separator}${digest(char)}`,
  };
};
const imageItem = (tags, char = "1", { separator = ":", prNumber = 12 } = {}) => {
  const registry = registryOf(prNumber);
  return {
    name: `${registry.name}/dockerImages/backend@sha256${separator}${digest(char)}`,
    uri: `${registry.image}@sha256:${digest(char)}`,
    tags,
  };
};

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
    if (page === undefined) throw new Error("unexpected request");
    if (page instanceof Response) return page;
    const { last = index === pages.length - 1, ...body } = page;
    if (!last) body.nextPageToken = `page-${index + 1}`;
    return Response.json(body);
  };
  return { request, calls, state };
};
const lastPage = (page) => ({ ...page, last: true });

const probe = (desired, request, token = accessToken) =>
  observeRepositoryImages({ desired, accessToken: token, request });

// Exercise tag validation only through the complete repository observation.
// Supply a valid image page, then let each test control the package listing.
const observe = (desired, request, extraImages = []) => {
  const prNumber = Number(desired.resources.pr_number);
  const own = imageItem([desired.version.image_tag], "1", { prNumber });
  return probe(desired, (input, init) => new URL(input).pathname.endsWith("/dockerImages")
    ? Response.json({ dockerImages: [own, ...extraImages] })
    : request(input, init));
};

const assertReadOnly = (calls, endpoint, fields) => {
  for (const { url, init } of calls) {
    assert.equal(url.origin + url.pathname, endpoint);
    assert.deepEqual(url.searchParams.getAll("fields"), [fields]);
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal(init.body, undefined);
    assert.equal(init.headers.Authorization, `Bearer ${accessToken}`);
    assert.ok(init.signal instanceof AbortSignal);
  }
};

test("reads every page of the PR's own tags collection with a strict read-only request", async () => {
  const desired = desiredFor();
  const { request, calls, state } = listing([
    { tags: [tagItem(headTag(12, "b"), "2")] },
    {},
    { tags: [tagItem(desired.version.image_tag, "1", { separator: "%3A" })] },
  ]);

  assert.deepEqual(await observe(desired, request, [imageItem([headTag(12, "b")], "2")]), {
    state: "present",
    value: {
      tags: [
        { tag: desired.version.image_tag, digest: `sha256:${digest("1")}` },
        { tag: headTag(12, "b"), digest: `sha256:${digest("2")}` },
      ],
    },
  });
  assert.equal(calls.length, 3);
  assert.equal(state.peak, 1, "pages are read one at a time");
  assertReadOnly(calls, `${api}/${registryOf(12).packageName}/tags`, "tags(name,version),nextPageToken");
  calls.forEach(({ url }, index) => {
    assert.deepEqual(url.searchParams.getAll("pageToken"), index === 0 ? [] : [`page-${index}`]);
  });
  assert.deepEqual(await observe(desired, listing([{}]).request), { state: "unknown", reason: "images-mismatched" });
});

test("each PR reads its own repository and sibling PRs at the same head stay apart", async () => {
  for (const prNumber of [1, 12, 123]) {
    const { request, calls } = listing([{ tags: [tagItem(headTag(prNumber), "1", { prNumber })] }]);
    const evidence = await observe(desiredFor(prNumber), request);
    assert.deepEqual(evidence.value.tags.map(({ tag }) => tag), [headTag(prNumber)]);
    assert.equal(calls[0].url.pathname, `/v1/${registryOf(prNumber).packageName}/tags`);
  }
  // A sibling's tag that leaked into PR 12's repository is never PR 12's.
  for (const foreign of [headTag(1), headTag(123), `${idOf(12)}${sha("a")}`, `x${headTag(12)}`]) {
    assert.deepEqual(
      await observe(desiredFor(12), listing([{ tags: [tagItem(foreign)] }]).request),
      { state: "unknown", reason: "tag-malformed" },
      foreign
    );
  }
});

test("duplicate, malformed, foreign or noncanonical tags make the whole answer unknown", async () => {
  const own = headTag(12);
  const { packageName } = registryOf(12);
  const foreignPackage = packageName.replace("/backend", "/other");
  const otherRepository = registryOf(123).packageName;
  for (const [items, reason] of [
    [[tagItem(own), tagItem(own, "2")], "tag-duplicate"],
    [[tagItem("latest")], "tag-malformed"],
    [[tagItem(`${own}-1`)], "tag-malformed"],
    [[tagItem(`${idOf(12)}-${sha("A")}`)], "tag-malformed"],
    [[tagItem(`${idOf(12)}-${sha("a").slice(1)}`)], "tag-malformed"],
    [[{ name: tagItem(own).name }], "tag-malformed"],
    [[{ ...tagItem(own), extra: "x" }], "tag-malformed"],
    [[{ ...tagItem(own), version: 1 }], "tag-malformed"],
    [[{ ...tagItem(own), name: `${foreignPackage}/tags/${own}` }], "tag-malformed"],
    [[{ ...tagItem(own), name: `${otherRepository}/tags/${own}` }], "tag-malformed"],
    [[{ ...tagItem(own), version: `${foreignPackage}/versions/sha256:${digest("1")}` }], "tag-malformed"],
    [[{ ...tagItem(own), name: `${packageName}/tags/${own}/x` }], "tag-malformed"],
    [[{ ...tagItem(own), name: `${packageName}/tags/${own}%2Fx` }], "tag-malformed"],
    [[{ ...tagItem(own), name: `${packageName}/tags/` }], "tag-malformed"],
    [[{ ...tagItem(own), version: `${packageName}/versions/sha256:${"A".repeat(64)}` }], "tag-malformed"],
    [[{ ...tagItem(own), version: `${packageName}/versions/sha256:${digest("1").slice(1)}` }], "tag-malformed"],
    [[{ ...tagItem(own), version: `${packageName}/versions/sha512:${digest("1")}` }], "tag-malformed"],
    [[{ ...tagItem(own), version: `${packageName}/versions/sha256%253A${digest("1")}` }], "tag-malformed"],
  ]) {
    const evidence = await observe(desiredFor(12), listing([{ tags: [tagItem(headTag(12, "f"), "f")] }, { tags: items }]).request);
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
    [{ desired: { ...desired, environment_id: idOf(13) }, accessToken, request }, "desired-invalid"],
    [{ desired: { ...desired, resources: { ...desired.resources, image_repository: registryOf(13).image } }, accessToken, request }, "desired-invalid"],
    [{ desired: { ...desired, resources: { ...desired.resources, image_repository: "example.invalid/x" } }, accessToken, request }, "desired-invalid"],
    [{ desired: { ...desired, version: { ...desired.version, image_tag: headTag(13) } }, accessToken, request }, "desired-invalid"],
    [{ desired: undefined, accessToken, request }, "desired-invalid"],
    [{ desired, accessToken: "bad token", request }, "credentials-invalid"],
    [{ desired, accessToken: undefined, request }, "credentials-invalid"],
    [{ desired, accessToken, request: undefined }, "images-unreadable"],
  ]) {
    assert.deepEqual(await observeRepositoryImages(input), { state: "unknown", reason });
  }
  assert.deepEqual(await observeRepositoryImages(undefined), { state: "unknown", reason: "desired-invalid" });
  assert.equal(calls, 0);
});

const imagesEndpoint = (prNumber = 12) => `${api}/${registryOf(prNumber).name}/dockerImages`;

test("probes every page of the whole repository, then cross-checks every tag", async () => {
  const desired = desiredFor();
  const current = desired.version.image_tag;
  const older = headTag(12, "b");
  const { request, calls, state } = listing([
    { dockerImages: [imageItem([older], "2")] },
    {},
    lastPage({ dockerImages: [imageItem([current], "1", { separator: "%3A" })] }),
    { tags: [tagItem(current, "1")] },
    { tags: [tagItem(older, "2", { separator: "%3a" })] },
  ]);
  assert.deepEqual(await probe(desired, request), {
    state: "present",
    value: {
      tags: [
        { tag: current, digest: `sha256:${digest("1")}` },
        { tag: older, digest: `sha256:${digest("2")}` },
      ],
    },
  });
  assert.equal(calls.length, 5);
  assert.equal(state.peak, 1);
  assertReadOnly(calls.slice(0, 3), imagesEndpoint(), "dockerImages(name,uri,tags),nextPageToken");
  assertReadOnly(calls.slice(3), `${api}/${registryOf(12).packageName}/tags`, "tags(name,version),nextPageToken");
  assert.deepEqual(calls.map(({ url }) => url.searchParams.get("pageToken")), [null, "page-1", "page-2", null, "page-4"]);
});

test("an empty repository is absent without reading the backend package", async () => {
  for (const pages of [[{}], [{ dockerImages: [] }], [{}, { dockerImages: [] }]]) {
    const { request, calls } = listing(pages);
    assert.deepEqual(await probe(desiredFor(), request), { state: "absent" });
    assert.equal(calls.length, pages.length);
    assert.ok(calls.every(({ url }) => url.pathname.endsWith("/dockerImages")));
  }
});

test("a probe at a shared head reads only its own repository and never confuses sibling PRs", async () => {
  for (const prNumber of [1, 12, 123]) {
    const own = headTag(prNumber);
    const { request, calls } = listing([
      lastPage({ dockerImages: [imageItem([own], "1", { prNumber })] }),
      { tags: [tagItem(own, "1", { prNumber })] },
    ]);
    const evidence = await probe(desiredFor(prNumber), request);
    assert.deepEqual(evidence.value.tags, [{ tag: own, digest: `sha256:${digest("1")}` }]);
    assert.equal(calls[0].url.origin + calls[0].url.pathname, imagesEndpoint(prNumber));
  }
  // PR 1's and PR 123's images, or their tags, are never PR 12's evidence.
  for (const prNumber of [1, 123]) {
    const foreign = headTag(prNumber);
    for (const pages of [
      [{ dockerImages: [imageItem([foreign], "1", { prNumber })] }],
      [{ dockerImages: [imageItem([foreign])] }],
      [lastPage({ dockerImages: [imageItem([headTag(12)])] }), { tags: [tagItem(foreign)] }],
    ]) {
      const evidence = await probe(desiredFor(12), listing(pages).request);
      assert.equal(evidence.state, "unknown", JSON.stringify(pages));
    }
  }
});

test("untagged, foreign, duplicate, malformed or mismatched images are unknown with a fixed reason", async () => {
  const own = headTag(12);
  const second = headTag(12, "b");
  const registry = registryOf(12);
  const good = imageItem([own]);
  const ownTags = { tags: [tagItem(own)] };
  const cases = [
    [[{ dockerImages: [imageItem([])] }], "image-malformed"],
    [[{ dockerImages: [{ name: good.name, uri: good.uri }] }], "image-malformed"],
    [[{ dockerImages: [{ ...good, tags: own }] }], "image-malformed"],
    [[{ dockerImages: [{ ...good, tags: [own, second] }] }], "image-malformed"],
    [[{ dockerImages: [{ ...good, tags: [own, "latest"] }] }], "image-malformed"],
    [[{ dockerImages: [imageItem(["latest"])] }], "image-malformed"],
    [[{ dockerImages: [imageItem([`${own}-1`])] }], "image-malformed"],
    [[{ dockerImages: [{ ...good, extra: "x" }] }], "image-malformed"],
    [[{ dockerImages: [{ ...good, imageSizeBytes: "1" }] }], "image-malformed"],
    [[{ dockerImages: [{ ...good, name: `${registry.name}/dockerImages/other@sha256:${digest("1")}` }] }], "image-malformed"],
    [[{ dockerImages: [{ ...good, name: `${registry.name}/dockerImages/backend%2Fx@sha256:${digest("1")}` }] }], "image-malformed"],
    [[{ dockerImages: [{ ...good, name: `${registryOf(123).name}/dockerImages/backend@sha256:${digest("1")}` }] }], "image-malformed"],
    [[{ dockerImages: [{ ...good, name: `${registry.name}/dockerImages/backend@sha256%253A${digest("1")}` }] }], "image-malformed"],
    [[{ dockerImages: [{ ...good, name: `${registry.name}/dockerImages/backend@sha256:${"A".repeat(64)}` }] }], "image-malformed"],
    [[{ dockerImages: [{ ...good, name: `${registry.name}/dockerImages/backend:${own}` }] }], "image-malformed"],
    [[{ dockerImages: [{ ...good, uri: `${registry.image}@sha256:${digest("2")}` }] }], "image-malformed"],
    [[{ dockerImages: [{ ...good, uri: `${registry.image}@sha256%3A${digest("1")}` }] }], "image-malformed"],
    [[{ dockerImages: [{ ...good, uri: `${registryOf(123).image}@sha256:${digest("1")}` }] }], "image-malformed"],
    [[{ dockerImages: [{ ...good, uri: `${registry.image}:${own}` }] }], "image-malformed"],
    [[{ dockerImages: [{ ...good, uri: 1 }] }], "image-malformed"],
    [[{ dockerImages: [good] }, { dockerImages: [imageItem([second])] }], "image-duplicate"],
    [[{ dockerImages: [good] }, { dockerImages: [imageItem([own], "2")] }], "image-duplicate"],
    [[{ dockerImages: [good, { ...good, name: good.name.replace(":", "%3A") }] }], "image-duplicate"],
    // Cross-check of the complete tags listing.
    [[lastPage({ dockerImages: [good] }), {}], "images-mismatched"],
    [[lastPage({ dockerImages: [good] }), { tags: [tagItem(own, "2")] }], "images-mismatched"],
    [[lastPage({ dockerImages: [good] }), ownTags, { tags: [tagItem(second, "2")] }], "images-mismatched"],
    [[lastPage({ dockerImages: [good, imageItem([second], "2")] }), ownTags], "images-mismatched"],
    [[lastPage({ dockerImages: [good] }), { tags: [tagItem(own), tagItem(own)] }], "tag-duplicate"],
    [[lastPage({ dockerImages: [good] }), { tags: [tagItem(own), tagItem("latest")] }], "tag-malformed"],
    [[lastPage({ dockerImages: [good] }), new Response(null, { status: 404 })], "metadata-unavailable"],
    [[lastPage({ dockerImages: [good] }), ownTags, Response.json({ tags: null })], "metadata-invalid"],
    // Provider envelope and transport failures.
    [[{ dockerImages: [good] }, new Response(null, { status: 404 })], "metadata-unavailable"],
    [[{ dockerImages: null }], "metadata-invalid"],
    [[{ dockerImages: [good], images: [] }], "metadata-invalid"],
    [[Response.json({ error: { code: 404 } }, { status: 404 })], "metadata-unavailable"],
    [[new Response("not json")], "metadata-invalid"],
  ];
  for (const [pages, reason] of cases) {
    assert.deepEqual(await probe(desiredFor(12), listing(pages).request), { state: "unknown", reason }, JSON.stringify(pages));
  }
  const leaked = await probe(desiredFor(12), () => { throw new Error(accessToken); });
  assert.deepEqual(leaked, { state: "unknown", reason: "metadata-unavailable" });
});
