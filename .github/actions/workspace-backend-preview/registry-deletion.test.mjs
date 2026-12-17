import assert from "node:assert/strict";
import { test } from "node:test";
import { previewImageRegistry } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { deleteDrainedPreviewRegistry } from "./registry-deletion.mjs";
import {
  accessToken,
  created,
  desired,
  desiredFor,
  digest,
  done,
  emptyResponse,
  headDigest,
  headTag,
  isDelete,
  isImagesRead,
  isPoll,
  isRepositoryRead,
  isRunRead,
  location,
  notFound,
  operation,
  operationName,
  registry,
  repositoryUrl,
  revision,
  sandbox,
  service,
  sha,
} from "./registry-deletion.test-utils.mjs";

/** Runs one deletion against `box`, recording the callbacks. */
const remove = async (box, { authorize = async () => true, ...overrides } = {}) => {
  const authorized = [];
  const waits = [];
  const result = await deleteDrainedPreviewRegistry({
    desired,
    created,
    imageDigest: headDigest,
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

/**
 * No request but the one exact repository DELETE ever changes anything: it
 * is bodyless, unconditional on any header the service lacks, sent at most
 * once and never redirected.
 */
const assertWrites = (calls, deletes) => {
  for (const call of calls.filter((entry) => !isDelete(entry))) assert.equal(call.method, "GET");
  const sent = calls.filter(isDelete);
  assert.equal(sent.length, deletes);
  for (const { url, init } of sent) {
    assert.equal(url.href, repositoryUrl);
    assert.equal(init.body, undefined);
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.Authorization, `Bearer ${accessToken}`);
    assert.equal(Object.hasOwn(init.headers, "Content-Type"), false);
  }
};

/** Every request of one complete drained-evidence pass. */
const passReads = 1 + 2 + 2 + 2 + 1;

test("deletes a drained repository after one authorization and two evidence passes", async () => {
  const box = sandbox({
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
  assert.equal(box.calls.slice(0, deleteAt).filter(isRunRead).length, 4);
  assert.equal(box.calls.filter(isPoll).length, 2);
  assert.deepEqual(waits, [3000, 3000]);
  // After the operation: one repository readback and both reference listings.
  const after = box.calls.slice(deleteAt + 1).filter((call) => !isPoll(call));
  assert.equal(after.filter(isRepositoryRead).length, 1);
  assert.equal(after.filter(isRunRead).length, 2);
  assert.equal(after.length, 3);
});

test("accepts an operation that is already done or carries only empty metadata", async () => {
  const metadata = { "@type": "type.googleapis.com/google.devtools.artifactregistry.v1.OperationMetadata" };
  for (const reply of [done(), done({ metadata }), done({ name: `projects/759037106024/locations/europe-west1/operations/op-1` })]) {
    const box = sandbox({ deleteReply: () => Response.json(reply), polls: [] });
    const { result, waits } = await remove(box);
    assert.equal(result, true);
    assert.deepEqual(waits, []);
    assertWrites(box.calls, 1);
  }
});

test("polls without a wait hook through the default timer", async () => {
  const box = sandbox({ deleteReply: () => Response.json(done()), polls: [] });
  const result = await deleteDrainedPreviewRegistry({
    desired, created, imageDigest: headDigest, accessToken, request: box.request, authorize: () => true,
  });
  assert.equal(result, true);
});

test("ignores sibling previews at the same commit and digest", async () => {
  const sibling = desiredFor(123);
  const siblingImage = previewImageRegistry(sibling.environment_id).image;
  const siblingTag = sibling.version.image_tag;
  const box = sandbox({
    services: [service(`${sibling.environment_id}-api`, [`${siblingImage}@${headDigest}`, `${siblingImage}:${siblingTag}`])],
    revisions: [
      revision(`${sibling.environment_id}-api`, `${sibling.environment_id}-api-00001-abc`, [`${siblingImage}@${headDigest}`]),
    ],
  });
  assert.equal((await remove(box)).result, true);
  assertWrites(box.calls, 1);
});

test("refuses invalid input before any request or authorization", async () => {
  const valid = () => ({
    desired, created, imageDigest: headDigest, accessToken, authorize: () => true,
  });
  const altered = structuredClone(desired);
  altered.resources.image_repository = previewImageRegistry(desiredFor(13).environment_id).image;
  const hidden = sandbox();
  const hiddenInput = Object.defineProperty({ ...valid(), request: hidden.request }, "accessToken", { enumerable: false });
  assert.equal(await deleteDrainedPreviewRegistry(hiddenInput), false);
  assert.deepEqual(hidden.calls, []);
  const otherHead = structuredClone(desired);
  otherHead.version.image_tag = `${desired.environment_id}-${sha("b")}`;
  const cases = [
    null,
    [],
    {},
    { ...valid(), desired: altered },
    { ...valid(), desired: otherHead },
    { ...valid(), desired: undefined },
    { ...valid(), created: "2026-12-01T10:00:00+00:00" },
    { ...valid(), created: "2026-02-30T10:00:00Z" },
    { ...valid(), created: 1 },
    { ...valid(), imageDigest: headDigest.toUpperCase() },
    { ...valid(), imageDigest: "1".repeat(64) },
    { ...valid(), imageDigest: `sha512:${"1".repeat(128)}` },
    { ...valid(), accessToken: "" },
    { ...valid(), accessToken: "bad token" },
    { ...valid(), authorize: true },
    { ...valid(), wait: undefined },
    { ...valid(), wait: 3000 },
    { ...valid(), extra: true },
    { ...valid(), [Symbol("extra")]: true },
  ];
  for (const input of cases) {
    const box = sandbox();
    const authorize = () => assert.fail("authorized");
    const body = input === null || Array.isArray(input)
      ? input
      : { ...input, request: box.request, ...(Object.hasOwn(input, "authorize") ? {} : { authorize }) };
    assert.equal(await deleteDrainedPreviewRegistry(body), false);
    assert.deepEqual(box.calls, []);
  }
  const box = sandbox();
  const missing = { ...valid() };
  delete missing.created;
  assert.equal(await deleteDrainedPreviewRegistry({ ...missing, request: box.request }), false);
  assert.equal(await deleteDrainedPreviewRegistry({ ...valid() }), false);
  const accessor = { ...valid(), request: box.request };
  Object.defineProperty(accessor, "imageDigest", { enumerable: true, get: () => headDigest });
  assert.equal(await deleteDrainedPreviewRegistry(accessor), false);
  const inherited = Object.assign(Object.create({ created }), { ...valid(), request: box.request });
  delete inherited.created;
  assert.equal(await deleteDrainedPreviewRegistry(inherited), false);
  class Input {
    constructor() {
      Object.assign(this, { ...valid(), request: box.request });
    }
  }
  assert.equal(await deleteDrainedPreviewRegistry(new Input()), false);
  assert.equal(await deleteDrainedPreviewRegistry(), false);
  assert.deepEqual(box.calls, []);
});

/** A complete pass whose evidence the given sandbox state refuses. */
const refusedBefore = {
  "a missing repository": { repository: undefined },
  "another creation time": { repository: { ...sandbox().state.repository, createTime: "2026-12-01T10:00:01Z" } },
  "a foreign repository label": {
    repository: { ...sandbox().state.repository, labels: { ...sandbox().state.repository.labels, owner: "other" } },
  },
  "a cleanup policy": {
    repository: { ...sandbox().state.repository, cleanupPolicies: { keep: { action: "KEEP" } } },
  },
  "an empty repository": { images: [] },
  "another digest at the head tag": { images: [{ tag: headTag, digest: digest("2") }] },
  "an older head image beside it": {
    images: [{ tag: headTag, digest: headDigest }, { tag: `${desired.environment_id}-${sha("b")}`, digest: digest("2") }],
  },
  "a sibling's tag in the repository": {
    images: [{ tag: headTag, digest: headDigest }, { tag: desiredFor(123).version.image_tag, digest: headDigest }],
  },
  "a published tag missing from the image list": {
    tags: [{ tag: headTag, digest: headDigest }, { tag: `${desired.environment_id}-${sha("b")}`, digest: digest("2") }],
  },
  "a tags listing at another digest": { tags: [{ tag: headTag, digest: digest("2") }] },
  "an empty tags listing": { tags: [] },
  "a service on the head tag": { services: [service("wp-api", [`${registry.image}:${headTag}`])] },
  "a revision on the head digest": { revisions: [revision("wp-api", "wp-api-00001-abc", [`${registry.image}@${headDigest}`])] },
  "a sidecar on the head digest": {
    services: [service("other", ["us-docker.pkg.dev/cloudrun/container/hello", `${registry.image}@${headDigest}`])],
  },
  "an ambiguous reference spelling": {
    revisions: [revision("other", "other-00001-abc", [`${registry.registryUri.toUpperCase()}/backend:${headTag}`])],
  },
  "a reference to another package": { services: [service("other", [`${registry.registryUri}/worker@${headDigest}`])] },
  "a reference to an unlisted tag": {
    services: [service("other", [`${registry.image}:${desired.environment_id}-${sha("b")}`])],
  },
};

for (const [name, state] of Object.entries(refusedBefore)) {
  test(`refuses ${name} before authorization`, async () => {
    const box = sandbox(state);
    const { result, authorized } = await remove(box);
    assert.equal(result, false);
    assert.deepEqual(authorized, []);
    assertWrites(box.calls, 0);
  });
}

test("refuses unreadable or partial evidence before authorization", async () => {
  const failures = [
    (call) => (isRepositoryRead(call) ? Response.json({ error: { code: 500 } }, { status: 500 }) : undefined),
    (call) => (isRepositoryRead(call) ? new Response("", { status: 404 }) : undefined),
    (call) => (isImagesRead(call) ? Response.json({}, { status: 503 }) : undefined),
    (call) => (isImagesRead(call) ? Response.json({ dockerImages: [], unexpected: true }) : undefined),
    (call) => (call.url.pathname.endsWith("/revisions") ? Response.json({ revisions: [], nextPageToken: "x" }) : undefined),
    (call) => (isRunRead(call) ? new Response(null, { status: 302, headers: { location: "https://example.com" } }) : undefined),
    (call) => {
      if (isRunRead(call)) throw new Error(`lost reply for ${accessToken}`);
    },
  ];
  for (const intercept of failures) {
    const box = sandbox({ intercept });
    const { result, authorized } = await remove(box);
    assert.equal(result, false);
    assert.deepEqual(authorized, []);
    assertWrites(box.calls, 0);
  }
});

test("refuses evidence that moves within the first pass", async () => {
  const drifts = {
    "repository recreated around the scan": (call, state, calls) => {
      if (isRepositoryRead(call) && calls.filter(isRepositoryRead).length === 2) {
        state.repository = { ...state.repository, createTime: "2026-12-02T10:00:00Z" };
      }
    },
    "image pushed around the scan": (call, state, calls) => {
      if (isImagesRead(call) && calls.filter(isImagesRead).length === 2) {
        state.images = [...state.images, { tag: `${desired.environment_id}-${sha("c")}`, digest: digest("3") }];
      }
    },
    "tags listing drifting from images": (call, state, calls) => {
      if (isImagesRead(call) && calls.filter(isImagesRead).length === 2) {
        state.tags = [{ tag: headTag, digest: digest("4") }];
      }
    },
    "repository deleted around the scan": (call, state, calls) => {
      if (isRepositoryRead(call) && calls.filter(isRepositoryRead).length === 2) state.repository = undefined;
    },
  };
  for (const intercept of Object.values(drifts)) {
    const box = sandbox({ intercept });
    const { result, authorized } = await remove(box);
    assert.equal(result, false);
    assert.deepEqual(authorized, []);
    assertWrites(box.calls, 0);
  }
});

test("demands exactly one authorization yielding literal true", async () => {
  const answers = [
    async () => false,
    async () => "true",
    async () => 1,
    async () => ({ allowed: true }),
    async () => undefined,
    () => {
      throw new Error(accessToken);
    },
    async () => Promise.reject(new Error(accessToken)),
  ];
  for (const authorize of answers) {
    const box = sandbox();
    const { result, authorized } = await remove(box, { authorize });
    assert.equal(result, false);
    assert.equal(authorized.length, 1);
    assert.equal(box.calls.length, passReads);
    assertWrites(box.calls, 0);
  }
});

test("accepts a synchronous literal true", async () => {
  const box = sandbox();
  const { result, authorized } = await remove(box, { authorize: () => true });
  assert.equal(result, true);
  assert.equal(authorized.length, 1);
});

test("refuses a change made while authorization was pending", async () => {
  const changes = {
    "a new service reference": (state) => {
      state.services = [service("wp-api", [`${registry.image}@${headDigest}`])];
    },
    "a new revision reference": (state) => {
      state.revisions = [revision("wp-api", "wp-api-00002-def", [`${registry.image}:${headTag}`])];
    },
    "a recreated repository": (state) => {
      state.repository = { ...state.repository, createTime: "2026-12-03T10:00:00.5Z" };
    },
    "a deleted repository": (state) => {
      state.repository = undefined;
    },
    "a pushed image": (state) => {
      state.images = [...state.images, { tag: `${desired.environment_id}-${sha("d")}`, digest: digest("5") }];
    },
    "a changed policy": (state) => {
      state.repository = { ...state.repository, dockerConfig: { immutableTags: false } };
    },
  };
  for (const change of Object.values(changes)) {
    const box = sandbox();
    const { result, authorized } = await remove(box, {
      authorize: async () => {
        change(box.state);
        return true;
      },
    });
    assert.equal(result, false);
    assert.equal(authorized.length, 1);
    // The second pass ran and stopped at the first read that refused.
    assert.equal(box.calls.length > passReads && box.calls.length <= passReads * 2, true);
    assertWrites(box.calls, 0);
  }
});

test("refuses a change during the second pass", async () => {
  const box = sandbox({
    intercept: (call, state, calls) => {
      if (isRunRead(call) && calls.filter(isRunRead).length === 3) {
        state.services = [service("wp-api", [`${registry.image}@${headDigest}`])];
      }
    },
  });
  const { result } = await remove(box);
  assert.equal(result, false);
  assertWrites(box.calls, 0);
});

/** Delete replies that end the call after one DELETE and no retry. */
const refusedReplies = {
  "a missing repository": () => notFound(),
  "a conflict": () => Response.json({ error: { code: 409, status: "ABORTED" } }, { status: 409 }),
  "a permission error": () => Response.json({ error: { code: 403, status: "PERMISSION_DENIED" } }, { status: 403 }),
  "a server error": () => Response.json({ error: { code: 500, status: "INTERNAL" } }, { status: 500 }),
  "an accepted status": () => Response.json(done(), { status: 202 }),
  "a redirect": () => new Response(null, { status: 307, headers: { location: repositoryUrl } }),
  "a lost reply": () => {
    throw new TypeError(`socket closed ${accessToken}`);
  },
  "a body that is not JSON": () => new Response("ok", { status: 200 }),
  "an oversized body": () => Response.json(operation({ done: false, metadata: { pad: "x".repeat(70_000) } })),
  "an operation error": () => Response.json(operation({ done: true, error: { code: 9, message: "repository in use" } })),
  "an operation of another project": () =>
    Response.json(done({ name: "projects/other-project/locations/europe-west1/operations/op-1" })),
  "an operation of another region": () =>
    Response.json(done({ name: "projects/deskohub-workspace-sandbox/locations/us-central1/operations/op-1" })),
  "an operation of another API": () => Response.json(done({ name: "operations/op-1" })),
  "an operation without a name": () => Response.json({ done: true, response: emptyResponse }),
  "a URL as the operation name": () => Response.json(done({ name: `https://evil.test/v1/${operationName}` })),
  "an operation path traversal": () => Response.json(done({ name: `${location}/operations/../../x` })),
  "an unexpected operation field": () => Response.json(done({ extra: true })),
  "an operation response that is not Empty": () =>
    Response.json(done({ response: { "@type": "type.googleapis.com/google.devtools.artifactregistry.v1.Repository" } })),
  "an Empty with fields": () => Response.json(done({ response: { ...emptyResponse, value: 1 } })),
  "a done operation without a response": () => Response.json(operation({ done: true })),
  "a pending operation with a response": () => Response.json(operation({ done: false, response: emptyResponse })),
  "a non-boolean done": () => Response.json(operation({ done: "true", response: emptyResponse })),
  "unexpected operation metadata": () => Response.json(done({ metadata: { "@type": "other", verb: "delete" } })),
};

for (const [name, deleteReply] of Object.entries(refusedReplies)) {
  test(`refuses ${name} from the delete without a retry`, async () => {
    const box = sandbox({ deleteReply, polls: [] });
    const { result, authorized, waits } = await remove(box);
    assert.equal(result, false);
    assert.equal(authorized.length, 1);
    assertWrites(box.calls, 1);
    assert.equal(box.calls.at(-1).method, "DELETE");
    assert.deepEqual(waits, []);
  });
}

test("refuses failed or foreign operation polls", async () => {
  const replies = [
    () => Response.json(done({ name: `${location}/operations/op-2` })),
    () => Response.json({ error: { code: 500 } }, { status: 500 }),
    () => notFound(),
    () => Response.json(operation({ done: true, error: { code: 13 } })),
    () => {
      throw new Error(accessToken);
    },
    () => new Response(null, { status: 302, headers: { location: "https://example.com" } }),
  ];
  for (const reply of replies) {
    const box = sandbox({ polls: [reply] });
    const { result, waits } = await remove(box);
    assert.equal(result, false);
    assert.deepEqual(waits, [3000]);
    assertWrites(box.calls, 1);
    assert.equal(box.calls.filter(isPoll).length, 1);
    assert.equal(isPoll(box.calls.at(-1)), true);
  }
});

test("stops after ten polls of an operation that never finishes", async () => {
  const box = sandbox({ polls: Array.from({ length: 20 }, () => () => Response.json(operation({ done: false }))) });
  const { result, waits } = await remove(box);
  assert.equal(result, false);
  assert.equal(box.calls.filter(isPoll).length, 10);
  assert.deepEqual(waits, Array(10).fill(3000));
  assertWrites(box.calls, 1);
  assert.equal(isPoll(box.calls.at(-1)), true);
});

test("polls exactly the operation the delete named", async () => {
  const box = sandbox();
  await remove(box);
  const polls = box.calls.filter(isPoll);
  assert.equal(polls.length, 1);
  assert.equal(polls[0].url.href, `https://artifactregistry.googleapis.com/v1/${operationName}`);
  assert.equal(polls[0].init.redirect, "error");
  assert.equal(polls[0].init.body, undefined);
});

test("refuses a failing wait hook without polling", async () => {
  const box = sandbox();
  const { result } = await remove(box, {
    wait: async () => {
      throw new Error("interrupted");
    },
  });
  assert.equal(result, false);
  assertWrites(box.calls, 1);
  assert.equal(box.calls.filter(isPoll).length, 0);
});

test("refuses a deletion that cannot be confirmed afterwards", async () => {
  const afterDelete = (calls) => calls.some(isDelete);
  const cases = {
    "a repository still present": (call, state, calls) =>
      afterDelete(calls) && isRepositoryRead(call) ? Response.json(sandbox().state.repository) : undefined,
    "a bare 404": (call, state, calls) =>
      afterDelete(calls) && isRepositoryRead(call) ? new Response("", { status: 404 }) : undefined,
    "a 404 of another status": (call, state, calls) =>
      afterDelete(calls) && isRepositoryRead(call)
        ? Response.json({ error: { code: 404, status: "PERMISSION_DENIED" } }, { status: 404 })
        : undefined,
    "a forbidden readback": (call, state, calls) =>
      afterDelete(calls) && isRepositoryRead(call)
        ? Response.json({ error: { code: 403, status: "PERMISSION_DENIED" } }, { status: 403 })
        : undefined,
    "a reference created meanwhile": (call, state, calls) => {
      if (afterDelete(calls) && isRunRead(call)) state.revisions = [revision("x", "x-00001-abc", [`${registry.image}@${headDigest}`])];
    },
    "an unreadable reference listing": (call, state, calls) =>
      afterDelete(calls) && isRunRead(call) ? Response.json({}, { status: 500 }) : undefined,
  };
  for (const intercept of Object.values(cases)) {
    const box = sandbox({ intercept });
    const { result } = await remove(box);
    assert.equal(result, false);
    assertWrites(box.calls, 1);
  }
});

test("never sends a write through the read paths", async () => {
  const box = sandbox();
  await remove(box);
  const writes = box.calls.filter((call) => call.method !== "GET");
  assert.deepEqual(writes.map((call) => [call.method, call.url.href]), [["DELETE", repositoryUrl]]);
  for (const call of box.calls) {
    assert.equal(["artifactregistry.googleapis.com", "run.googleapis.com"].includes(call.url.hostname), true);
    assert.equal(call.url.href.includes("/packages/backend/versions"), false);
  }
});

test("answers a boolean only, whatever fails", async () => {
  const hostile = [
    sandbox({ intercept: () => Promise.reject(new Error(accessToken)) }),
    sandbox({ deleteReply: () => Promise.reject(new Error(accessToken)) }),
    sandbox({ intercept: (call) => (isDelete(call) ? "not a response" : undefined) }),
  ];
  for (const box of hostile) {
    const { result } = await remove(box);
    assert.equal(result, false);
  }
  const box = sandbox();
  const result = await deleteDrainedPreviewRegistry(
    new Proxy({}, { getOwnPropertyDescriptor: () => assert.fail("proxy read") })
  );
  assert.equal(result, false);
  assert.deepEqual(box.calls, []);
});
