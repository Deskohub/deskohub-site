import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  desiredPreviewEnvironment,
  previewEnvironmentState,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { buildRecordKey, buildRecordSchema } from "./build-record.mjs";
import { transitionBuildRecord } from "./build-record-write.mjs";

// A synthetic Cloud Storage. Every value is a stub; nothing here reaches a
// real bucket.
const accessToken = "stub-access-token";
const repositoryId = 1015951989;
const workflowId = "1234567";
const sha = (char) => char.repeat(40);
const bucket = previewEnvironmentState.bucket;
const readBase = `https://storage.googleapis.com/storage/v1/b/${bucket}`;
const uploadBase = `https://storage.googleapis.com/upload/storage/v1/b/${bucket}/o`;
const firstGeneration = "1700000000000001";

const desiredFor = (prNumber = 42, headSha = sha("a")) =>
  desiredPreviewEnvironment({
    repository_id: repositoryId,
    pr_number: prNumber,
    head_sha: headSha,
    head_ref: `feat/pr-${prNumber}`,
  });

const claimFor = (desired, overrides = {}) => ({
  repository_id: String(repositoryId),
  environment_id: desired.environment_id,
  pr_number: desired.resources.pr_number,
  workflow_id: workflowId,
  run_id: "9001",
  run_attempt: "1",
  workflow_sha: sha("b"),
  head_sha: desired.version.head_sha,
  ...overrides,
});

const recordFor = (desired, claim = null) => ({
  schema: buildRecordSchema,
  repository_id: String(repositoryId),
  environment_id: desired.environment_id,
  pr_number: desired.resources.pr_number,
  workflow_id: workflowId,
  owner: claim && {
    run_id: claim.run_id,
    run_attempt: claim.run_attempt,
    workflow_sha: claim.workflow_sha,
    head_sha: claim.head_sha,
  },
});

const json = (status, body, headers = {}) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

/**
 * One bucket holding records by key. Uploads honour `ifGenerationMatch` and
 * bump the generation; `upload` and `afterUpload` hooks let a test lose,
 * fail or race a write.
 */
const world = (records = {}, hooks = {}) => {
  let next = BigInt(firstGeneration);
  const objects = new Map();
  for (const [key, record] of Object.entries(records)) {
    objects.set(key, { generation: String(next++), bytes: JSON.stringify(record) });
  }
  const calls = [];
  const put = (key, bytes) => {
    const object = { generation: String(next++), bytes };
    objects.set(key, object);
    return object;
  };
  const request = async (url, init) => {
    calls.push({ url, init });
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.Authorization, `Bearer ${accessToken}`);
    const parsed = new URL(url);
    const path = `${parsed.origin}${parsed.pathname}`;
    if (init.method === "POST") {
      assert.equal(path, uploadBase);
      assert.equal(parsed.searchParams.get("uploadType"), "media");
      const key = parsed.searchParams.get("name");
      const apply = () => {
        const live = objects.get(key);
        // Real GCS creates a missing object only for ifGenerationMatch=0.
        const match = parsed.searchParams.get("ifGenerationMatch");
        if (match === "0" ? live !== undefined : live?.generation !== match) return undefined;
        return put(key, init.body);
      };
      if (hooks.upload) return hooks.upload({ apply, key, init });
      const written = apply();
      if (!written) return json(412, { error: { code: 412, message: `leak ${accessToken}` } });
      hooks.afterUpload?.({ put, key });
      return json(200, { bucket, name: key, generation: written.generation });
    }
    assert.equal(init.method, "GET");
    assert.equal(init.body, undefined);
    if (path === readBase) return json(200, { name: bucket, projectNumber: "759037106024" });
    const prefix = `${readBase}/o/`;
    assert.ok(path.startsWith(prefix), `unexpected request ${url}`);
    const key = decodeURIComponent(path.slice(prefix.length));
    const live = objects.get(key);
    if (!live) return json(404, { error: { code: 404 } });
    if (parsed.searchParams.get("alt") === "media") {
      if (parsed.searchParams.get("ifGenerationMatch") !== live.generation) return json(412, { error: { code: 412 } });
      return new Response(live.bytes, { status: 200, headers: { "x-goog-generation": live.generation } });
    }
    return json(200, { bucket, name: key, generation: live.generation });
  };
  const posts = () => calls.filter(({ init }) => init.method === "POST");
  const recordAt = (key) => {
    const live = objects.get(key);
    return live && { generation: live.generation, record: JSON.parse(live.bytes) };
  };
  return { request, calls, posts, objects, put, recordAt };
};

const transition = (input) =>
  transitionBuildRecord({
    accessToken,
    workflowId,
    generation: firstGeneration,
    authorize: () => true,
    ...input,
  });

describe("transitionBuildRecord", () => {
  test("claims the idle record at the verified generation", async () => {
    const desired = desiredFor();
    const key = buildRecordKey(desired.environment_id);
    const store = world({ [key]: recordFor(desired) });
    const claim = claimFor(desired);
    const order = [];
    const result = await transition({
      operation: "claim",
      desired,
      claim,
      request: async (url, init) => {
        order.push(init.method);
        return store.request(url, init);
      },
      authorize: async () => {
        order.push("authorize");
        return true;
      },
    });
    assert.deepEqual(result, { state: "claimed", generation: "1700000000000002" });
    assert.deepEqual(store.recordAt(key), { generation: "1700000000000002", record: recordFor(desired, claim) });
    // Fresh read, authorization, one write, verifying readback.
    assert.deepEqual(order, ["GET", "GET", "GET", "authorize", "POST", "GET", "GET", "GET"]);
    const [post] = store.posts();
    const url = new URL(post.url);
    assert.equal(url.searchParams.get("ifGenerationMatch"), firstGeneration);
    assert.equal(url.searchParams.get("name"), key);
    assert.equal(post.init.headers["Content-Type"], "application/json");
  });

  for (const outcome of ["success", "conflict", "lost response"]) {
    test("publication reservation keeps the owner on " + outcome, async () => {
      const desired = desiredFor();
      const key = buildRecordKey(desired.environment_id);
      const claim = claimFor(desired);
      const record = recordFor(desired, claim);
      const store = world({ [key]: record });
      let attempts = 0;
      const request = async (url, init) => {
        if (init.method !== "POST") return store.request(url, init);
        attempts++;
        assert.equal(new URL(url).searchParams.get("ifGenerationMatch"), firstGeneration);
        if (outcome === "conflict") return new Response(null, { status: 412 });
        const response = await store.request(url, init);
        if (outcome === "lost response") throw new Error("unconfirmed");
        return response;
      };
      const result = await transition({ operation: "publish", desired, claim, request });
      const generation = "1700000000000002";
      assert.equal(attempts, 1);
      assert.deepEqual(store.recordAt(key), { record, generation: outcome === "conflict" ? firstGeneration : generation });
      assert.deepEqual(result, outcome === "success"
        ? { state: "publishing", generation }
        : { state: "refused", reason: outcome === "conflict" ? "write-conflict" : "write-unconfirmed" });
    });
  }

  test("releases exactly the owned record", async () => {
    const desired = desiredFor();
    const key = buildRecordKey(desired.environment_id);
    const claim = claimFor(desired);
    const store = world({ [key]: recordFor(desired, claim) });
    const result = await transition({ operation: "release", desired, claim, request: store.request });
    assert.deepEqual(result, { state: "released", generation: "1700000000000002" });
    assert.deepEqual(store.recordAt(key).record, recordFor(desired));
    assert.deepEqual(Buffer.from(store.objects.get(key).bytes), Buffer.from(JSON.stringify(recordFor(desired))));
  });

  test("refuses invalid input before any request", async () => {
    const desired = desiredFor();
    const key = buildRecordKey(desired.environment_id);
    const store = world({ [key]: recordFor(desired) });
    const claim = claimFor(desired);
    const tampered = structuredClone(desired);
    tampered.resources.state.bucket = "another-bucket";
    const { run_attempt: _omitted, ...withoutAttempt } = claim;
    const cases = [
      [{ operation: "steal" }, "invalid-operation"],
      [{ operation: "toString" }, "invalid-operation"],
      [{ operation: undefined }, "invalid-operation"],
      [{ request: undefined }, "invalid-input"],
      [{ request: "fetch" }, "invalid-input"],
      [{ authorize: true }, "invalid-input"],
      [{ authorize: undefined }, "invalid-input"],
      [{ accessToken: undefined }, "invalid-input"],
      [{ accessToken: "bad token" }, "invalid-input"],
      [{ workflowId: Number(workflowId) }, "invalid-input"],
      [{ workflowId: "01" }, "invalid-input"],
      [{ generation: 1700000000000001 }, "invalid-input"],
      [{ generation: "0" }, "invalid-input"],
      [{ generation: "01" }, "invalid-input"],
      [{ generation: "-1" }, "invalid-input"],
      [{ desired: undefined }, "invalid-scope"],
      [{ desired: tampered }, "invalid-scope"],
      [{ claim: undefined }, "invalid-claim"],
      [{ claim: null }, "invalid-claim"],
      [{ claim: withoutAttempt }, "invalid-claim"],
      [{ claim: { ...claim, extra: "1" } }, "invalid-claim"],
      [{ claim: { ...claim, run_id: 9001 } }, "invalid-claim"],
      [{ claim: { ...claim, run_id: "0" } }, "invalid-claim"],
      [{ claim: { ...claim, run_attempt: "01" } }, "invalid-claim"],
      [{ claim: { ...claim, workflow_sha: sha("B") } }, "invalid-claim"],
      [{ claim: { ...claim, workflow_id: "7654321" } }, "invalid-claim"],
      [{ claim: { ...claim, repository_id: "1" } }, "invalid-claim"],
      [{ claim: { ...claim, pr_number: "43" } }, "invalid-claim"],
      [{ claim: { ...claim, environment_id: desiredFor(43).environment_id } }, "invalid-claim"],
      // A claim must name the desired head, even an otherwise valid one.
      [{ claim: { ...claim, head_sha: sha("c") } }, "invalid-claim"],
    ];
    for (const operation of ["claim", "publish", "release"]) {
      for (const [overrides, reason] of cases) {
        const result = await transition({ operation, desired, claim, request: store.request, ...overrides });
        assert.deepEqual(result, { state: "refused", reason }, JSON.stringify(overrides));
      }
    }
    assert.equal(store.calls.length, 0);
    assert.equal(store.recordAt(key).generation, firstGeneration);
  });

  test("never creates a missing record", async () => {
    const desired = desiredFor();
    const store = world();
    for (const operation of ["claim", "publish", "release"]) {
      const result = await transition({ operation, desired, claim: claimFor(desired), request: store.request });
      assert.deepEqual(result, { state: "refused", reason: "record-unverified" });
    }
    assert.equal(store.posts().length, 0);
    assert.equal(store.objects.size, 0);
  });

  test("refuses a generation other than the verified one", async () => {
    const desired = desiredFor();
    const key = buildRecordKey(desired.environment_id);
    const store = world({ [key]: recordFor(desired) });
    let authorized = false;
    const result = await transition({
      operation: "claim",
      desired,
      claim: claimFor(desired),
      request: store.request,
      generation: "1700000000000000",
      authorize: () => {
        authorized = true;
        return true;
      },
    });
    assert.deepEqual(result, { state: "refused", reason: "record-changed" });
    assert.equal(authorized, false);
    assert.equal(store.posts().length, 0);
  });

  test("claims only an idle record and reserves or releases only its own", async () => {
    const desired = desiredFor();
    const key = buildRecordKey(desired.environment_id);
    const claim = claimFor(desired);
    const cases = [
      ["claim", recordFor(desired, claim), claim, "record-not-idle"],
      ["claim", recordFor(desired, claimFor(desired, { run_id: "9002" })), claim, "record-not-idle"],
      ["publish", recordFor(desired), claim, "record-not-owned"],
      ["publish", recordFor(desired, claimFor(desired, { run_id: "9002" })), claim, "record-not-owned"],
      ["release", recordFor(desired), claim, "record-not-owned"],
      ["release", recordFor(desired, claimFor(desired, { run_id: "9002" })), claim, "record-not-owned"],
      ["release", recordFor(desired, claimFor(desired, { run_attempt: "2" })), claim, "record-not-owned"],
      ["release", recordFor(desired, claimFor(desired, { workflow_sha: sha("d") })), claim, "record-not-owned"],
      ["release", recordFor(desired, claimFor(desired, { head_sha: sha("e") })), claim, "record-not-owned"],
      // A foreign binding under this key never reads at all.
      ["release", { ...recordFor(desired, claim), workflow_id: "7654321" }, claim, "record-unverified"],
      ["claim", { ...recordFor(desired), pr_number: "43" }, claim, "record-unverified"],
    ];
    for (const [operation, record, input, reason] of cases) {
      const store = world({ [key]: record });
      const result = await transition({ operation, desired, claim: input, request: store.request });
      assert.deepEqual(result, { state: "refused", reason }, `${operation} ${JSON.stringify(record)}`);
      assert.equal(store.posts().length, 0);
    }
  });

  test("writes only after authorize resolves to exactly true", async () => {
    const desired = desiredFor();
    const key = buildRecordKey(desired.environment_id);
    for (const authorize of [
      () => false,
      () => "true",
      () => 1,
      () => undefined,
      async () => false,
      () => {
        throw new Error(`leak ${accessToken}`);
      },
      () => Promise.reject(new Error("fenced")),
    ]) {
      const store = world({ [key]: recordFor(desired) });
      const result = await transition({ operation: "claim", desired, claim: claimFor(desired), request: store.request, authorize });
      assert.deepEqual(result, { state: "refused", reason: "unauthorized" });
      assert.equal(store.posts().length, 0);
      assert.deepEqual(store.recordAt(key), { generation: firstGeneration, record: recordFor(desired) });
    }
  });

  test("lets exactly one of two same-generation claims win", async () => {
    const desired = desiredFor();
    const key = buildRecordKey(desired.environment_id);
    const store = world({ [key]: recordFor(desired) });
    const first = claimFor(desired, { run_id: "9001" });
    const second = claimFor(desired, { run_id: "9002" });
    // Both pass their fresh read before either writes.
    let arrived = 0;
    let open;
    const barrier = new Promise((resolve) => {
      open = resolve;
    });
    const authorize = async () => {
      if (++arrived === 2) open();
      await barrier;
      return true;
    };
    const results = await Promise.all(
      [first, second].map((claim) =>
        transition({ operation: "claim", desired, claim, request: store.request, authorize })
      )
    );
    assert.equal(store.posts().length, 2);
    const won = results.filter((result) => result.state === "claimed");
    assert.equal(won.length, 1);
    assert.deepEqual(
      results.find((result) => result.state === "refused"),
      { state: "refused", reason: "write-conflict" }
    );
    const winner = results[0].state === "claimed" ? first : second;
    assert.deepEqual(store.recordAt(key), { generation: won[0].generation, record: recordFor(desired, winner) });
  });

  test("never overwrites a change made after the fresh read", async () => {
    const desired = desiredFor();
    const key = buildRecordKey(desired.environment_id);
    const claim = claimFor(desired);
    const store = world({ [key]: recordFor(desired, claim) });
    const other = recordFor(desired, claimFor(desired, { run_id: "9003" }));
    const result = await transition({
      operation: "release",
      desired,
      claim,
      request: store.request,
      authorize: () => {
        store.put(key, JSON.stringify(other));
        return true;
      },
    });
    assert.deepEqual(result, { state: "refused", reason: "write-conflict" });
    assert.deepEqual(store.recordAt(key).record, other);
  });

  test("treats a lost or unexpected write response as unconfirmed, without retry or readback", async () => {
    const desired = desiredFor();
    const key = buildRecordKey(desired.environment_id);
    const uploads = [
      // Applied, but the response never arrived.
      ({ apply }) => {
        apply();
        throw new TypeError("socket hang up");
      },
      // Applied, then a server error.
      ({ apply }) => {
        apply();
        return json(503, { error: { message: `leak ${accessToken}` } });
      },
      () => json(500, {}),
      () => json(429, {}),
      () => json(404, {}),
      () => new Response(null, { status: 302, headers: { location: "https://example.test/" } }),
      () => ({ status: 200 }),
      ({ apply, key: name }) => json(200, { bucket, name, generation: apply().generation, padding: "x".repeat(70_000) }),
      ({ apply }) => json(200, { bucket, name: `${key}.tmp`, generation: apply().generation }),
      ({ apply, key: name }) => json(200, { bucket: "other", name, generation: apply().generation }),
      ({ apply, key: name }) => json(200, { bucket, name, generation: Number(apply().generation) }),
      ({ key: name }) => json(200, { bucket, name, generation: firstGeneration }),
      ({ key: name }) => json(200, { bucket, name }),
      () => new Response("not json", { status: 200 }),
    ];
    for (const upload of uploads) {
      const store = world({ [key]: recordFor(desired) }, { upload });
      const result = await transition({ operation: "claim", desired, claim: claimFor(desired), request: store.request });
      assert.deepEqual(result, { state: "refused", reason: "write-unconfirmed" });
      assert.equal(store.posts().length, 1);
      // Nothing reads or writes after the one ambiguous write.
      assert.equal(store.calls.at(-1).init.method, "POST");
      assert.ok(!JSON.stringify(result).includes(accessToken));
    }
  });

  test("refuses a write the readback does not confirm", async () => {
    const desired = desiredFor();
    const key = buildRecordKey(desired.environment_id);
    const claim = claimFor(desired);
    const afterUploads = [
      // Another writer replaced the object right after the upload.
      ({ put, key: name }) => put(name, JSON.stringify(recordFor(desired, claimFor(desired, { run_id: "9004" })))),
      // Same content, but a newer generation than the upload returned.
      ({ put, key: name }) => put(name, JSON.stringify(recordFor(desired, claim))),
      // The object no longer reads as a record.
      ({ put, key: name }) => put(name, "{"),
    ];
    for (const operation of ["claim", "publish", "release"]) {
      const initial = recordFor(desired, operation === "claim" ? null : claim);
      for (const afterUpload of afterUploads) {
        const store = world({ [key]: initial }, { afterUpload });
        const result = await transition({ operation, desired, claim, request: store.request });
        assert.deepEqual(result, { state: "refused", reason: "write-unconfirmed" });
        assert.equal(store.posts().length, 1);
      }
    }
    const deleted = world({ [key]: recordFor(desired) }, { afterUpload: ({ key: name }) => deleted.objects.delete(name) });
    assert.deepEqual(await transition({ operation: "claim", desired, claim, request: deleted.request }), {
      state: "refused",
      reason: "write-unconfirmed",
    });
  });

  test("touches only its own PR's record", async () => {
    const desired = desiredFor(42);
    const other = desiredFor(43);
    const key = buildRecordKey(desired.environment_id);
    const otherKey = buildRecordKey(other.environment_id);
    const otherClaim = claimFor(other);
    const store = world({ [key]: recordFor(desired), [otherKey]: recordFor(other, otherClaim) });
    const before = store.recordAt(otherKey);

    const claimed = await transition({ operation: "claim", desired, claim: claimFor(desired), request: store.request });
    assert.equal(claimed.state, "claimed");
    // Another PR's claim through this PR's environment is never exact.
    assert.deepEqual(
      await transition({ operation: "release", desired, claim: otherClaim, request: store.request, generation: before.generation }),
      { state: "refused", reason: "invalid-claim" }
    );
    assert.deepEqual(store.recordAt(otherKey), before);
    assert.ok(store.calls.every(({ url }) => !url.includes(encodeURIComponent(otherKey)) && !url.includes(other.environment_id)));
  });

  test("claims and releases in sequence", async () => {
    const desired = desiredFor();
    const key = buildRecordKey(desired.environment_id);
    const store = world({ [key]: recordFor(desired) });
    const claim = claimFor(desired);
    const claimed = await transition({ operation: "claim", desired, claim, request: store.request });
    assert.equal(claimed.state, "claimed");
    // The stale idle generation can no longer be claimed again.
    assert.deepEqual(await transition({ operation: "claim", desired, claim, request: store.request }), {
      state: "refused",
      reason: "record-changed",
    });
    const released = await transition({
      operation: "release",
      desired,
      claim,
      request: store.request,
      generation: claimed.generation,
    });
    assert.deepEqual(released, { state: "released", generation: "1700000000000003" });
    assert.deepEqual(store.recordAt(key).record, recordFor(desired));
  });
});
