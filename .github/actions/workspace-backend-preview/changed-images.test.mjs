import assert from "node:assert/strict";
import { test } from "node:test";
import { previewImageRegistry } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { maxChangedHeads, verifyChangedImages } from "./changed-images.mjs";
import {
  changedSandbox,
  environmentId,
  groupedImages,
  history,
  imageItem,
  imagesOf,
  latest,
  latestDigest,
  record,
  tagOf,
} from "./changed-images.test-utils.mjs";
import { deleteChangedPreviewRegistry, deleteDrainedPreviewRegistry } from "./registry-deletion.mjs";
import {
  accessToken,
  api,
  created,
  desiredFor,
  digest,
  done,
  isDelete,
  isImagesRead,
  isPoll,
  isRepositoryRead,
  isRunRead,
  notFound,
  operation,
  registry,
  repositoryUrl,
  revision,
  service,
  sha,
} from "./registry-deletion.test-utils.mjs";

const tagsUrl = `${api}/${registry.packageName}/tags`;
const isTagsRead = ({ method, url }) => method === "GET" && url.origin + url.pathname === tagsUrl;

/** Runs one verification against `box`. */
const verify = (box, overrides = {}) =>
  verifyChangedImages({
    desired: latest,
    accessToken,
    request: box.request,
    history: history(),
    imageDigest: latestDigest,
    ...overrides,
  });

/** Runs one changed-head deletion against `box`, recording the callbacks. */
const remove = async (box, { authorize = async () => true, ...overrides } = {}) => {
  const authorized = [];
  const waits = [];
  const result = await deleteChangedPreviewRegistry({
    desired: latest,
    created,
    imageDigest: latestDigest,
    history: history(),
    accessToken,
    request: box.request,
    authorize: (...args) => {
      authorized.push({ args, before: box.calls.length });
      return authorize();
    },
    wait: async (ms) => {
      waits.push(ms);
    },
    ...overrides,
  });
  return { result, authorized, waits };
};

/** Only the one exact bodyless repository DELETE ever changes anything. */
const assertWrites = (calls, deletes) => {
  for (const call of calls.filter((entry) => !isDelete(entry))) {
    assert.equal(call.method, "GET");
    assert.equal(call.init.body, undefined);
  }
  const sent = calls.filter(isDelete);
  assert.equal(sent.length, deletes);
  for (const { url, init } of sent) {
    assert.equal(url.href, repositoryUrl);
    assert.equal(init.body, undefined);
    assert.equal(init.redirect, "error");
  }
};

/** Every request of one complete evidence pass. */
const passReads = 1 + 2 + 2 + 2 + 1;

// --- verifyChangedImages ---------------------------------------------------

test("accepts every prior head image and the latest one, reading the listings only", async () => {
  const box = changedSandbox();
  assert.equal(await verify(box), true);
  assert.deepEqual(box.calls.map((call) => (isImagesRead(call) ? "images" : isTagsRead(call) ? "tags" : "other")), [
    "images",
    "tags",
  ]);
  assertWrites(box.calls, 0);
});

test("accepts a single prior head and a long history", async () => {
  const one = [record("a", digest("1"))];
  assert.equal(await verify(changedSandbox({ images: imagesOf(one) }), { history: one }), true);
  const many = ["0", "1", "2", "4", "5", "6", "7", "8", "9", "d", "e", "f"].map((char, index) =>
    record(char, digest(String(index % 3)))
  );
  assert.equal(await verify(changedSandbox({ images: imagesOf(many) }), { history: many }), true);
});

test("accepts the latest head not yet published only when its tag is absent", async () => {
  assert.equal(await verify(changedSandbox({ images: imagesOf(history(), null) }), { imageDigest: null }), true);
  assert.equal(await verify(changedSandbox(), { imageDigest: null }), false);
  assert.equal(await verify(changedSandbox({ images: imagesOf(history(), null) })), false);
});

test("accepts one Docker image carrying several expected tags of one digest", async () => {
  const shared = [record("a", digest("1")), record("b", digest("1"))];
  const box = changedSandbox({ images: imagesOf(shared, digest("1")) });
  assert.equal(box.state.images.length, 3);
  assert.deepEqual(groupedImages(box.state.images).map(({ tags }) => tags.length), [3]);
  assert.equal(await verify(box, { history: shared, imageDigest: digest("1") }), true);
  // The latest image may also repeat one older head's digest.
  const repeated = changedSandbox({ images: imagesOf(history(), digest("1")) });
  assert.equal(await verify(repeated, { imageDigest: digest("1") }), true);
});

test("reads every page of both listings", async () => {
  const pages = (key, items) =>
    items.map((item, index) => ({ [key]: [item], ...(index < items.length - 1 ? { nextPageToken: `p${index + 1}` } : {}) }));
  const images = groupedImages(imagesOf(history()));
  const tags = imagesOf(history()).map(({ tag, digest: value }) => ({
    name: `${registry.packageName}/tags/${tag}`,
    version: `${registry.packageName}/versions/${value}`,
  }));
  const served = { images: pages("dockerImages", images), tags: [{}, ...pages("tags", tags)] };
  served.tags[0].nextPageToken = "p0";
  const box = changedSandbox({
    intercept: (call) => {
      if (isImagesRead(call)) return Response.json(served.images.shift());
      if (isTagsRead(call)) return Response.json(served.tags.shift());
    },
  });
  assert.equal(await verify(box), true);
  assert.equal(box.calls.filter(isImagesRead).length, 3);
  assert.equal(box.calls.filter(isTagsRead).length, 4);
});

/** Repository states that never match the two prior heads and the latest. */
const mismatched = {
  "a missing oldest image": imagesOf(history()).slice(1),
  "a missing middle image": imagesOf(history()).filter(({ tag }) => tag !== tagOf("b")),
  "a missing latest image": imagesOf(history(), null),
  "an old tag at another digest": imagesOf([record("a", digest("1")), record("b", digest("9"))]),
  "the latest tag at another digest": imagesOf(history(), digest("9")),
  "an unexpected head of this PR": [...imagesOf(history()), { tag: tagOf("d"), digest: digest("4") }],
  "an unexpected tag on an expected image": [...imagesOf(history()), { tag: tagOf("d"), digest: digest("1") }],
  "a same-head sibling's tag": [...imagesOf(history()), { tag: desiredFor(123, sha("c")).version.image_tag, digest: latestDigest }],
  "an empty repository": [],
};

for (const [name, images] of Object.entries(mismatched)) {
  test(`refuses ${name}`, async () => {
    const box = changedSandbox({ images });
    assert.equal(await verify(box), false);
    assertWrites(box.calls, 0);
  });
}

/** Listings whose items or agreement are doubtful. */
const doubtful = {
  "an untagged image": (state) => {
    state.imageItems = [...groupedImages(state.images), imageItem(digest("5"), [])];
  },
  "an image without a tags field": (state) => {
    const { tags, ...untagged } = imageItem(digest("5"), []);
    state.imageItems = [...groupedImages(state.images), untagged];
  },
  "an image of another package": (state) => {
    state.imageItems = [...groupedImages(state.images), imageItem(digest("5"), [tagOf("d")], { packageName: "worker" })];
  },
  "one digest listed as two images": (state) => {
    state.images = imagesOf([record("a", digest("1")), record("b", digest("1"))]);
    state.imageItems = [imageItem(digest("1"), [tagOf("a")]), imageItem(digest("1"), [tagOf("b")]), imageItem(latestDigest, [latest.version.image_tag])];
  },
  "one tag on two images": (state) => {
    state.imageItems = [...groupedImages(state.images), imageItem(digest("5"), [tagOf("a")])];
  },
  "a tag repeated on one image": (state) => {
    state.imageItems = groupedImages(state.images).map((item) => ({ ...item, tags: [...item.tags, item.tags[0]] }));
  },
  "an image under a foreign URI": (state) => {
    state.imageItems = groupedImages(state.images).map((item, index) =>
      index === 0 ? { ...item, uri: item.uri.replace(registry.id, previewImageRegistry(desiredFor(13).environment_id).id) } : item
    );
  },
  "an image item with an extra field": (state) => {
    state.imageItems = groupedImages(state.images).map((item) => ({ ...item, updateTime: "2026-12-01T10:00:00Z" }));
  },
  "a tags listing missing an old tag": (state) => {
    state.tags = state.images.filter(({ tag }) => tag !== tagOf("a"));
  },
  "a tags listing with an extra tag": (state) => {
    state.tags = [...state.images, { tag: tagOf("d"), digest: digest("1") }];
  },
  "a tags listing at another digest": (state) => {
    state.tags = state.images.map((entry) => (entry.tag === tagOf("b") ? { ...entry, digest: digest("9") } : entry));
  },
  "a tags listing with a duplicate": (state) => {
    state.tags = [...state.images, state.images[0]];
  },
};

for (const [name, change] of Object.entries(doubtful)) {
  test(`refuses ${name}`, async () => {
    const box = changedSandbox();
    change(box.state);
    assert.equal(await verify(box), false);
    assertWrites(box.calls, 0);
  });
}

test("refuses unreadable or partial listings", async () => {
  const failures = [
    (call) => (isImagesRead(call) ? Response.json({}, { status: 500 }) : undefined),
    (call) => (isImagesRead(call) ? notFound() : undefined),
    (call) => (isTagsRead(call) ? notFound() : undefined),
    (call) => (isImagesRead(call) ? Response.json({ dockerImages: [], unexpected: true }) : undefined),
    (call) => (isTagsRead(call) ? Response.json({ tags: [], nextPageToken: "x" }) : undefined),
    (call) => (isImagesRead(call) ? new Response(null, { status: 302, headers: { location: "https://example.com" } }) : undefined),
    (call) => {
      if (isTagsRead(call)) throw new Error(`lost reply for ${accessToken}`);
    },
  ];
  for (const intercept of failures) {
    assert.equal(await verify(changedSandbox({ intercept })), false);
  }
});

/** History forms refused before any request. */
const invalidHistories = () => {
  const sparse = history();
  delete sparse[0];
  const holey = [record("a", digest("1")), , record("b", digest("2"))];
  const extended = Object.assign(history(), { extra: true });
  class Records extends Array {}
  const subclass = Records.from(history());
  const accessor = history();
  Object.defineProperty(accessor, "0", { enumerable: true, get: () => record("a", digest("1")) });
  const hiddenItem = history();
  Object.defineProperty(hiddenItem, "1", { enumerable: false, value: record("b", digest("2")) });
  const accessorField = record("a", digest("1"));
  Object.defineProperty(accessorField, "image_digest", { enumerable: true, get: () => digest("1") });
  const inherited = Object.assign(Object.create({ writer_endpoint: "e".repeat(64) }), record("a", digest("1")));
  delete inherited.writer_endpoint;
  const { writer_endpoint: _, ...missing } = record("a", digest("1"));
  return {
    "no history": undefined,
    "a null history": null,
    "an empty history": [],
    "a record instead of a list": record("a", digest("1")),
    "a sparse history": sparse,
    "a history with a hole": holey,
    "a history with an extra key": extended,
    "an Array subclass": subclass,
    "an accessor element": accessor,
    "a hidden element": hiddenItem,
    "an accessor field": [accessorField],
    "an inherited field": [inherited],
    "a missing field": [missing],
    "an extra field": [{ ...record("a", digest("1")), image: "x" }],
    "a null record": [null],
    "a short head SHA": [record("a", digest("1"), { head_sha: "a".repeat(39) })],
    "an uppercase head SHA": [record("a", digest("1"), { head_sha: "A".repeat(40) })],
    "a malformed deployment ID": [record("a", digest("1"), { deployment_id: "deployment-1" })],
    "a malformed digest": [record("a", digest("1"), { image_digest: "1".repeat(64) })],
    "an uppercase digest": [record("a", digest("1"), { image_digest: digest("A") })],
    "a malformed branch ID": [record("a", digest("1"), { database_branch_id: "branch-1" })],
    "a short writer endpoint": [record("a", digest("1"), { writer_endpoint: "e".repeat(63) })],
    "an uppercase writer endpoint": [record("a", digest("1"), { writer_endpoint: "E".repeat(64) })],
    "a non-string field": [record("a", digest("1"), { deployment_id: 1 })],
    "a revision tag collision between past heads": [
      record("a", digest("1")), record("b", digest("2"), {head_sha:"a".repeat(16)+"b".repeat(24)})
    ],
    "a revision tag collision with the incoming head": [
      record("a", digest("1"), {head_sha:"c".repeat(16)+"a".repeat(24)})
    ],
    "a repeated head": [record("a", digest("1")), record("a", digest("1"), { deployment_id: "dpl_other" })],
    "the latest head as a prior head": [record("a", digest("1")), record("c", digest("2"))],
    "a repeated deployment": [record("a", digest("1")), record("b", digest("2"), { deployment_id: "dpl_aaaaaaaa" })],
    "mixed database branches": [record("a", digest("1")), record("b", digest("2"), { database_branch_id: "br-other-1" })],
    "mixed writer endpoints": [record("a", digest("1")), record("b", digest("2"), { writer_endpoint: "f".repeat(64) })],
    "too many heads": Array.from({ length: maxChangedHeads + 1 }, (_, index) =>
      record("a", digest("1"), { head_sha: index.toString(16).padStart(16, "0").padEnd(40, "a"), deployment_id: `dpl_${index}` })
    ),
  };
};

for (const [name, value] of Object.entries(invalidHistories())) {
  test(`refuses ${name} before any request`, async () => {
    const box = changedSandbox();
    assert.equal(await verify(box, { history: value }), false);
    assert.deepEqual(box.calls, []);
  });
}

test("refuses other invalid input before any request", async () => {
  const otherHead = structuredClone(latest);
  otherHead.version.image_tag = tagOf("b");
  const cases = [
    { desired: otherHead },
    { desired: undefined },
    { desired: { ...latest, environment_id: "wp-000000-1" } },
    { imageDigest: undefined },
    { imageDigest: latestDigest.toUpperCase() },
    { imageDigest: "3".repeat(64) },
    { accessToken: "" },
    { accessToken: "bad token" },
    { request: undefined },
    { extra: true },
  ];
  for (const overrides of cases) {
    const box = changedSandbox();
    assert.equal(await verify(box, overrides), false);
    assert.deepEqual(box.calls, []);
  }
  const box = changedSandbox();
  const valid = { desired: latest, accessToken, request: box.request, history: history(), imageDigest: latestDigest };
  const { imageDigest: _, ...missing } = valid;
  assert.equal(await verifyChangedImages(missing), false);
  const accessor = { ...valid };
  Object.defineProperty(accessor, "history", { enumerable: true, get: () => history() });
  assert.equal(await verifyChangedImages(accessor), false);
  assert.equal(await verifyChangedImages(Object.assign(Object.create(null), valid)), false);
  assert.equal(await verifyChangedImages(new Proxy({}, { getOwnPropertyDescriptor: () => assert.fail("proxy read") })), false);
  assert.equal(await verifyChangedImages(), false);
  assert.deepEqual(box.calls, []);
});

test("reads the caller's history once, before any request", async () => {
  const box = changedSandbox({
    intercept: () => {
      records.length = 0;
      records.push(record("d", digest("4")));
    },
  });
  const records = history();
  assert.equal(await verify(box, { history: records }), true);
});

// --- deleteChangedPreviewRegistry ------------------------------------------

test("deletes a repository of several head images after one authorization and two passes", async () => {
  const box = changedSandbox({
    polls: [() => Response.json(operation({ done: false })), () => Response.json(done())],
  });
  const { result, authorized, waits } = await remove(box);
  assert.equal(result, true);
  assertWrites(box.calls, 1);
  assert.deepEqual(authorized, [{ args: [], before: passReads }]);
  const deleteAt = box.calls.findIndex(isDelete);
  assert.equal(deleteAt, 2 * passReads);
  assert.equal(box.calls.slice(0, deleteAt).filter(isRepositoryRead).length, 4);
  assert.equal(box.calls.slice(0, deleteAt).filter(isImagesRead).length, 4);
  assert.equal(box.calls.slice(0, deleteAt).filter(isTagsRead).length, 4);
  assert.equal(box.calls.slice(0, deleteAt).filter(isRunRead).length, 4);
  assert.deepEqual(waits, [3000, 3000]);
  const after = box.calls.slice(deleteAt + 1).filter((call) => !isPoll(call));
  assert.deepEqual(after.map((call) => (isRepositoryRead(call) ? "repository" : isRunRead(call) ? "run" : "other")).sort(), [
    "repository",
    "run",
    "run",
  ]);
});

test("deletes a repository whose heads share one image digest", async () => {
  const shared = [record("a", digest("1")), record("b", digest("1"))];
  const box = changedSandbox({ images: imagesOf(shared, digest("1")) });
  const { result } = await remove(box, { history: shared, imageDigest: digest("1") });
  assert.equal(result, true);
  assertWrites(box.calls, 1);
});

test("ignores a same-head sibling's references in its own repository", async () => {
  const sibling = desiredFor(123, sha("c"));
  const image = previewImageRegistry(sibling.environment_id).image;
  const box = changedSandbox({
    services: [service(`${sibling.environment_id}-api`, [`${image}@${digest("1")}`, `${image}:${sibling.version.image_tag}`])],
    revisions: [revision(`${sibling.environment_id}-api`, `${sibling.environment_id}-api-00001-abc`, [`${image}@${latestDigest}`])],
  });
  assert.equal((await remove(box)).result, true);
});

test("refuses invalid or unapproved input before any request or authorization", async () => {
  const cases = [
    { imageDigest: null },
    { imageDigest: undefined },
    { history: undefined },
    { history: [] },
    { history: [record("a", digest("1")), record("a", digest("2"), { deployment_id: "dpl_other" })] },
    { history: [record("a", digest("1")), record("b", digest("2"), { writer_endpoint: "f".repeat(64) })] },
    { history: [record("c", digest("1"))] },
    { created: "2026-12-01T10:00:00+00:00" },
    { accessToken: "bad token" },
    { wait: undefined },
    { extra: true },
  ];
  for (const overrides of cases) {
    const box = changedSandbox();
    const { result, authorized } = await remove(box, overrides);
    assert.equal(result, false);
    assert.deepEqual(authorized, []);
    assert.deepEqual(box.calls, []);
  }
  const box = changedSandbox();
  const { history: _, ...drained } = {
    desired: latest, created, imageDigest: latestDigest, history: history(), accessToken, request: box.request,
    authorize: () => assert.fail("authorized"),
  };
  assert.equal(await deleteChangedPreviewRegistry(drained), false);
  assert.equal(await deleteChangedPreviewRegistry({ ...drained, history: history(), authorize: true }), false);
  assert.equal(await deleteChangedPreviewRegistry(), false);
  assert.deepEqual(box.calls, []);
});

test("keeps the drained entry point to one head image", async () => {
  // The first-rollout path refuses a changed repository, with or without history.
  const box = changedSandbox();
  const input = {
    desired: latest, created, imageDigest: latestDigest, accessToken, request: box.request, authorize: () => true,
  };
  assert.equal(await deleteDrainedPreviewRegistry(input), false);
  assertWrites(box.calls, 0);
  const withHistory = changedSandbox();
  assert.equal(await deleteDrainedPreviewRegistry({ ...input, request: withHistory.request, history: history() }), false);
  assert.deepEqual(withHistory.calls, []);
  // Strict first rollout: one image, one tag, even when an older tag shares its digest.
  const shared = changedSandbox({ images: [{ tag: tagOf("a"), digest: latestDigest }, { tag: latest.version.image_tag, digest: latestDigest }] });
  assert.equal(await deleteDrainedPreviewRegistry({ ...input, request: shared.request }), false);
  assertWrites(shared.calls, 0);
  // The changed-head path refuses a first-rollout repository.
  const first = changedSandbox({ images: imagesOf([], latestDigest) });
  assert.equal((await remove(first)).result, false);
  assertWrites(first.calls, 0);
});

/** Repository states refused before authorization. */
const refusedBefore = {
  "a missing old image": { images: imagesOf(history()).slice(1) },
  "an unpublished latest image": { images: imagesOf(history(), null) },
  "an unexpected head image": { images: [...imagesOf(history()), { tag: tagOf("d"), digest: digest("4") }] },
  "a missing repository": { repository: undefined },
  "a service on an old tag": { services: [service("wp-api", [`${registry.image}:${tagOf("a")}`])] },
  "a revision on an old digest": { revisions: [revision("wp-api", "wp-api-00001-abc", [`${registry.image}@${digest("1")}`])] },
  "a service on the latest tag": { services: [service("wp-api", [`${registry.image}:${latest.version.image_tag}`])] },
  "a revision on the latest digest": { revisions: [revision("wp-api", "wp-api-00002-abc", [`${registry.image}@${latestDigest}`])] },
  "a reference to an unlisted tag": { services: [service("other", [`${registry.image}:${tagOf("d")}`])] },
  "a reference to an unlisted digest": { revisions: [revision("other", "other-00001-abc", [`${registry.image}@${digest("8")}`])] },
};

for (const [name, state] of Object.entries(refusedBefore)) {
  test(`refuses ${name} before authorization`, async () => {
    const box = changedSandbox(state);
    const { result, authorized } = await remove(box);
    assert.equal(result, false);
    assert.deepEqual(authorized, []);
    assertWrites(box.calls, 0);
  });
}

test("refuses unreadable evidence before authorization", async () => {
  const failures = [
    (call) => (isImagesRead(call) ? Response.json({}, { status: 503 }) : undefined),
    (call) => (isTagsRead(call) ? Response.json({ tags: [], unexpected: true }) : undefined),
    (call) => (call.url.pathname.endsWith("/revisions") ? Response.json({ revisions: [], nextPageToken: "x" }) : undefined),
  ];
  for (const intercept of failures) {
    const box = changedSandbox({ intercept });
    const { result, authorized } = await remove(box);
    assert.equal(result, false);
    assert.deepEqual(authorized, []);
    assertWrites(box.calls, 0);
  }
});

test("refuses a change made while authorization was pending", async () => {
  const changes = {
    "an old image deleted": (state) => {
      state.images = state.images.filter(({ tag }) => tag !== tagOf("a"));
    },
    "a new head pushed": (state) => {
      state.images = [...state.images, { tag: tagOf("d"), digest: digest("4") }];
    },
    "an old tag moved": (state) => {
      state.tags = state.images.map((entry) => (entry.tag === tagOf("b") ? { ...entry, digest: digest("9") } : entry));
    },
    "a reference to an old tag": (state) => {
      state.services = [service("wp-api", [`${registry.image}:${tagOf("b")}`])];
    },
    "a reference to the latest digest": (state) => {
      state.revisions = [revision("wp-api", "wp-api-00003-def", [`${registry.image}@${latestDigest}`])];
    },
    "a recreated repository": (state) => {
      state.repository = { ...state.repository, createTime: "2026-12-03T10:00:00.5Z" };
    },
  };
  for (const change of Object.values(changes)) {
    const box = changedSandbox();
    const { result, authorized } = await remove(box, {
      authorize: async () => {
        change(box.state);
        return true;
      },
    });
    assert.equal(result, false);
    assert.equal(authorized.length, 1);
    assert.equal(box.calls.length > passReads && box.calls.length <= passReads * 2, true);
    assertWrites(box.calls, 0);
  }
});

test("keeps its own copy of the approved history while authorization is pending", async () => {
  const records = history();
  const box = changedSandbox();
  const { result } = await remove(box, {
    history: records,
    authorize: async () => {
      records[0].image_digest = digest("9");
      records.push(record("d", digest("4")));
      return true;
    },
  });
  assert.equal(result, true);
  assertWrites(box.calls, 1);
});

test("demands one authorization yielding literal true", async () => {
  for (const authorize of [async () => false, async () => "true", () => Promise.reject(new Error(accessToken))]) {
    const box = changedSandbox();
    const { result, authorized } = await remove(box, { authorize });
    assert.equal(result, false);
    assert.equal(authorized.length, 1);
    assert.equal(box.calls.length, passReads);
    assertWrites(box.calls, 0);
  }
});

test("refuses a failed delete or operation without a retry", async () => {
  const replies = [
    { deleteReply: () => Response.json({ error: { code: 409, status: "ABORTED" } }, { status: 409 }), polls: [] },
    {
      deleteReply: () => {
        throw new TypeError(`socket closed ${accessToken}`);
      },
      polls: [],
    },
    { polls: [() => Response.json(operation({ done: true, error: { code: 9 } }))] },
  ];
  for (const overrides of replies) {
    const box = changedSandbox(overrides);
    const { result } = await remove(box);
    assert.equal(result, false);
    assertWrites(box.calls, 1);
  }
});

test("refuses a deletion whose readback finds a reference to any image", async () => {
  const afterDelete = (calls) => calls.some(isDelete);
  for (const image of [`${registry.image}:${tagOf("a")}`, `${registry.image}@${digest("2")}`, `${registry.image}@${latestDigest}`]) {
    const box = changedSandbox({
      intercept: (call, state, calls) => {
        if (afterDelete(calls) && isRunRead(call)) state.services = [service("x", [image])];
      },
    });
    const { result } = await remove(box);
    assert.equal(result, false);
    assertWrites(box.calls, 1);
  }
});

test("answers a boolean only, whatever fails", async () => {
  const hostile = [
    changedSandbox({ intercept: () => Promise.reject(new Error(accessToken)) }),
    changedSandbox({ intercept: (call) => (isDelete(call) ? "not a response" : undefined) }),
  ];
  for (const box of hostile) assert.equal((await remove(box)).result, false);
  assert.equal(
    await deleteChangedPreviewRegistry(new Proxy({}, { getOwnPropertyDescriptor: () => assert.fail("proxy read") })),
    false
  );
});

test("environment of the latest head owns the same repository as every prior head", () => {
  assert.equal(environmentId, desiredFor(12, sha("a")).environment_id);
  assert.equal(previewImageRegistry(environmentId).name, registry.name);
});
