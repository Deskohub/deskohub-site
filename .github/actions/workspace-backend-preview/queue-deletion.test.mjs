import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { previewQueueTopics } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { deleteDrainedPreviewQueue } from "./queue-deletion.mjs";
import { accessToken, desiredFor, queueName, sandbox } from "./queue.test-utils.mjs";

const tasksApi = "https://cloudtasks.googleapis.com/v2";
const cache = "workspace-cache-invalidation";
const holdCleanup = "workspace-reservation-hold-cleanup";
const etag = "BwU=";

/**
 * A synthetic sandbox whose queues have drained: every direct enqueue grant
 * is gone and no task is left. DELETE on a queue removes it and answers `{}`
 * unless a test overrides the answer.
 */
const drained = ({ pr = 17, topics = previewQueueTopics } = {}) => {
  const world = sandbox();
  const desired = desiredFor(pr);
  world.deploy(desired, topics);
  for (const topic of topics) {
    world.queuePolicies.set(queueName(desired, topic), { version: 1, etag, bindings: [] });
  }
  const deletes = [];
  world.deleteAnswer = (name) => {
    world.queues.delete(name);
    world.queuePolicies.delete(name);
    return Response.json({});
  };
  const request = world.request;
  world.request = async (input, options = {}) => {
    const url = new URL(input);
    if (url.origin === "https://cloudtasks.googleapis.com" && options.method === "DELETE") {
      world.calls.push({ url: String(input), options });
      const name = decodeURIComponent(url.pathname.replace(/^\/v2\//, ""));
      deletes.push(name);
      return world.deleteAnswer(name, options);
    }
    return request(input, options);
  };
  return { world, desired, deletes };
};

const run = ({ world, desired }, extra = {}) =>
  deleteDrainedPreviewQueue({
    desired,
    topic: cache,
    policyEtag: etag,
    accessToken,
    request: world.request,
    authorize: async () => true,
    ...extra,
  });

const summary = (world) =>
  world.calls.map(({ url, options }) => `${options.method ?? "GET"} ${url.replace(tasksApi, "")}`);

const tasksQuery = "pageSize=1&responseView=BASIC&fields=tasks%28name%29%2CnextPageToken";

describe("deleteDrainedPreviewQueue", () => {
  test("deletes exactly the drained, authorized queue and proves it gone", async () => {
    const setup = drained();
    const { world, desired, deletes } = setup;
    const name = queueName(desired, cache);
    const order = [];
    world.hooks.push((url, options) => order.push(`${options.method ?? "GET"} ${url.pathname}`));
    const authorize = async (...args) => {
      assert.deepEqual(args, []);
      order.push("authorize");
      return true;
    };

    assert.equal(await run(setup, { authorize }), true);

    assert.deepEqual(deletes, [name]);
    assert.equal(world.queues.has(name), false);
    for (const topic of previewQueueTopics.filter((topic) => topic !== cache)) {
      assert.equal(world.queues.has(queueName(desired, topic)), true);
    }
    const calls = summary(world);
    // Recheck configuration, policy and the task page after authorization.
    assert.deepEqual(calls.slice(0, 2).sort(), [`GET /${name}`, `POST /${name}:getIamPolicy`].sort());
    assert.equal(calls[2], `GET /${name}/tasks?${tasksQuery}`);
    assert.deepEqual(calls.slice(3, 5).sort(), calls.slice(0, 2).sort());
    assert.deepEqual(calls.slice(5), [
      `GET /${name}/tasks?${tasksQuery}`,
      `DELETE /${name}`,
      `GET /${name}`,
    ]);
    assert.equal(order.indexOf("authorize"), 3);
  });

  test("sends no body, follows no redirect and reaches only Cloud Tasks", async () => {
    const setup = drained();
    assert.equal(await run(setup), true);
    for (const { url, options } of setup.world.calls) {
      assert.equal(new URL(url).origin, "https://cloudtasks.googleapis.com");
      assert.equal(options.redirect, "error");
      assert.equal(options.headers.Authorization, `Bearer ${accessToken}`);
      assert.ok(options.signal instanceof AbortSignal);
      if (options.method === "DELETE") {
        assert.equal(options.body, undefined);
        assert.equal(options.headers["Content-Type"], undefined);
        assert.equal(new URL(url).search, "");
      }
    }
    // The caller owns the stage: no state listing, row or lease read.
    assert.equal(setup.world.calls.some(({ url }) => url.includes("storage.googleapis.com")), false);
    assert.equal(setup.world.calls.some(({ url }) => url.includes("iam.googleapis.com")), false);
  });

  test("deletes a single-producer queue under the same rules", async () => {
    const setup = drained();
    assert.equal(await run(setup, { topic: holdCleanup }), true);
    assert.deepEqual(setup.deletes, [queueName(setup.desired, holdCleanup)]);
  });

  test("keeps environments that share a head SHA fully isolated", async () => {
    const mine = drained({ pr: 17 });
    const theirs = desiredFor(18);
    mine.world.deploy(theirs);
    mine.world.queuePolicies.set(queueName(theirs, cache), { version: 1, etag, bindings: [] });
    assert.equal(theirs.version.head_sha, mine.desired.version.head_sha);

    const seen = new Map([[mine.desired.environment_id, []], [theirs.environment_id, []]]);
    const request = mine.world.request;
    const tagged = (environmentId) => async (input, options) => {
      seen.get(environmentId).push(String(input));
      return request(input, options);
    };
    const results = await Promise.all([
      run(mine, { request: tagged(mine.desired.environment_id) }),
      run(mine, { desired: theirs, request: tagged(theirs.environment_id) }),
      // A caller cannot steer the deletion to a mixed or foreign environment.
      run(mine, { desired: { ...theirs, environment_id: mine.desired.environment_id } }),
    ]);
    assert.deepEqual(results, [true, true, false]);
    assert.deepEqual(mine.deletes.sort(), [queueName(mine.desired, cache), queueName(theirs, cache)].sort());
    for (const [environmentId, urls] of seen) {
      const other = environmentId === theirs.environment_id ? mine.desired : theirs;
      assert.ok(urls.length > 0);
      assert.ok(urls.every((url) => url.includes(`/queues/${environmentId}-cache-invalidation`)));
      assert.ok(urls.every((url) => !url.includes(other.environment_id)));
    }
    for (const topic of previewQueueTopics.filter((topic) => topic !== cache)) {
      assert.equal(mine.world.queues.has(queueName(mine.desired, topic)), true);
      assert.equal(mine.world.queues.has(queueName(theirs, topic)), true);
    }
  });

  describe("refuses bad input before any request", () => {
    const cases = {
      "missing options": undefined,
      "extra option": { extra: 1 },
      "missing authorize": { authorize: undefined },
      "unknown topic": { topic: "workspace-fio-account-poll" },
      "inherited topic": { topic: "constructor" },
      "foreign queue name as topic": { topic: "wp-a272a6-17-cache-invalidation" },
      "non-canonical etag": { policyEtag: "BwU" },
      "empty etag": { policyEtag: "" },
      "bad token": { accessToken: "Bearer x" },
      "missing request": { request: undefined },
      "authorize not a function": { authorize: true },
    };
    for (const [label, extra] of Object.entries(cases)) {
      test(label, async () => {
        const setup = drained();
        let authorized = false;
        const base = {
          desired: setup.desired,
          topic: cache,
          policyEtag: etag,
          accessToken,
          request: setup.world.request,
          authorize: async () => (authorized = true),
        };
        const options = extra === undefined ? undefined : { ...base, ...extra };
        if (extra && Object.hasOwn(extra, "authorize") && extra.authorize === undefined) delete options.authorize;
        if (extra && Object.hasOwn(extra, "request") && extra.request === undefined) delete options.request;
        assert.equal(await deleteDrainedPreviewQueue(options), false);
        assert.deepEqual(setup.world.calls, []);
        assert.equal(authorized, false);
      });
    }

    test("non-canonical desired", async () => {
      const setup = drained();
      const desired = structuredClone(setup.desired);
      desired.resources.queues[cache] = "workspace-cache-invalidation";
      assert.equal(await run(setup, { desired }), false);
      assert.deepEqual(setup.world.calls, []);
    });

    test("getter options are refused and never read", async () => {
      const setup = drained();
      let reads = 0;
      const options = {
        desired: setup.desired,
        policyEtag: etag,
        accessToken,
        request: setup.world.request,
        authorize: async () => true,
      };
      Object.defineProperty(options, "topic", {
        enumerable: true,
        get: () => (reads += 1, cache),
      });
      assert.equal(await deleteDrainedPreviewQueue(options), false);
      assert.equal(reads, 0);
      assert.deepEqual(setup.world.calls, []);
    });

    test("an options object with a custom prototype", async () => {
      const setup = drained();
      const options = Object.assign(Object.create({ inherited: true }), {
        desired: setup.desired,
        topic: cache,
        policyEtag: etag,
        accessToken,
        request: setup.world.request,
        authorize: async () => true,
      });
      assert.equal(await deleteDrainedPreviewQueue(options), false);
      assert.deepEqual(setup.world.calls, []);
    });
  });

  test("uses the inputs as they were at the call, not later mutations", async () => {
    const setup = drained();
    const options = {
      desired: structuredClone(setup.desired),
      topic: cache,
      policyEtag: etag,
      accessToken,
      request: setup.world.request,
      authorize: async () => {
        options.topic = holdCleanup;
        options.desired.resources.queues[cache] = "someone-else";
        return true;
      },
    };
    assert.equal(await deleteDrainedPreviewQueue(options), true);
    assert.deepEqual(setup.deletes, [queueName(setup.desired, cache)]);
  });

  describe("refuses without authorization or DELETE when the initial evidence fails", () => {
    const cases = {
      "the queue is missing": ({ world, desired }) => world.queues.delete(queueName(desired, cache)),
      "the queue is paused": ({ world, desired }) => {
        world.queues.get(queueName(desired, cache)).state = "PAUSED";
      },
      "the queue has a queue-level target": ({ world, desired }) => {
        world.queues.get(queueName(desired, cache)).httpTarget = { uri: "https://example.test" };
      },
      "the retry contract drifted": ({ world, desired }) => {
        world.queues.get(queueName(desired, cache)).retryConfig.maxAttempts = 99;
      },
      "the queue answers under another name": ({ world, desired }) => {
        world.queues.get(queueName(desired, cache)).name = queueName(desired, holdCleanup);
      },
      "an enqueuer still holds its grant": ({ world, desired }) => {
        world.queuePolicies.get(queueName(desired, cache)).bindings = [
          { role: "roles/cloudtasks.enqueuer", members: ["serviceAccount:x@example.test"] },
        ];
      },
      "the policy etag moved": ({ world, desired }) => {
        world.queuePolicies.get(queueName(desired, cache)).etag = "BwY=";
      },
      "the policy carries an unknown field": ({ world, desired }) => {
        world.queuePolicies.get(queueName(desired, cache)).auditConfigs = [];
      },
      "the policy is missing": ({ world, desired }) => world.queuePolicies.delete(queueName(desired, cache)),
      "a task is pending": ({ world, desired }) =>
        world.tasks.set(queueName(desired, cache), { tasks: [{ name: "t" }] }),
      "the task list continues": ({ world, desired }) =>
        world.tasks.set(queueName(desired, cache), { nextPageToken: "more" }),
      "the task list is malformed": ({ world, desired }) =>
        world.tasks.set(queueName(desired, cache), { tasks: [], extra: true }),
    };
    for (const [label, arrange] of Object.entries(cases)) {
      test(label, async () => {
        const setup = drained();
        arrange(setup);
        let authorized = false;
        const result = await run(setup, { authorize: async () => (authorized = true) });
        assert.equal(result, false);
        assert.equal(authorized, false);
        assert.deepEqual(setup.deletes, []);
      });
    }

    test("a redirected read", async () => {
      const setup = drained();
      const request = setup.world.request;
      setup.world.request = async (input, options) =>
        String(input).endsWith(":getIamPolicy")
          ? new Response(null, { status: 302, headers: { Location: "https://example.test" } })
          : request(input, options);
      assert.equal(await run(setup), false);
      assert.deepEqual(setup.deletes, []);
    });

    test("an oversized read", async () => {
      const setup = drained();
      const request = setup.world.request;
      setup.world.request = async (input, options) =>
        String(input).includes("/tasks?")
          ? Response.json({ tasks: [] }, { headers: { "Content-Length": String(2 * 1024 * 1024) } })
          : request(input, options);
      assert.equal(await run(setup), false);
      assert.deepEqual(setup.deletes, []);
    });
  });

  describe("refuses DELETE without a literal true authorization", () => {
    for (const [label, authorize] of Object.entries({
      false: async () => false,
      "a truthy string": async () => "true",
      "a truthy object": async () => ({ ok: true }),
      "one": async () => 1,
      "a rejection": async () => {
        throw new Error("lease lost");
      },
      "a synchronous throw": () => {
        throw new Error("lease lost");
      },
    })) {
      test(label, async () => {
        const setup = drained();
        assert.equal(await run(setup, { authorize }), false);
        assert.deepEqual(setup.deletes, []);
      });
    }

    test("authorize runs once", async () => {
      const setup = drained();
      let calls = 0;
      assert.equal(await run(setup, { authorize: async () => (calls += 1, true) }), true);
      assert.equal(calls, 1);
    });
  });

  test("refuses when a task arrives while authorization runs", async () => {
    const setup = drained();
    const name = queueName(setup.desired, cache);
    const authorize = async () => {
      setup.world.tasks.set(name, { tasks: [{ name: "late" }] });
      return true;
    };
    assert.equal(await run(setup, { authorize }), false);
    assert.deepEqual(setup.deletes, []);
    assert.equal(setup.world.queues.has(name), true);
  });

  test("refuses when the queue vanishes while authorization runs", async () => {
    const setup = drained();
    const name = queueName(setup.desired, cache);
    const authorize = async () => {
      setup.world.queues.delete(name);
      return true;
    };
    assert.equal(await run(setup, { authorize }), false);
    assert.deepEqual(setup.deletes, []);
  });

  describe("treats every uncertain DELETE answer as unknown, without retry or readback", () => {
    const cases = {
      "a lost reply after the deletion": (world, name) => {
        world.queues.delete(name);
        throw new TypeError("socket hang up");
      },
      "403": () => Response.json({ error: { code: 403, status: "PERMISSION_DENIED" } }, { status: 403 }),
      "409": () => Response.json({ error: { code: 409, status: "ABORTED" } }, { status: 409 }),
      "404": () => Response.json({ error: { code: 404, status: "NOT_FOUND" } }, { status: 404 }),
      "500": () => Response.json({}, { status: 500 }),
      "a redirect": () => new Response(null, { status: 307, headers: { Location: "https://example.test" } }),
      "a redirected 200": () => {
        const response = Response.json({});
        Object.defineProperty(response, "redirected", { value: true });
        return response;
      },
      "a non-empty body": (world, name) => {
        world.queues.delete(name);
        return Response.json({ name });
      },
      "an empty body": (world, name) => {
        world.queues.delete(name);
        return new Response(null, { status: 200 });
      },
      "a non-object body": (world, name) => {
        world.queues.delete(name);
        return Response.json([]);
      },
      "invalid JSON": (world, name) => {
        world.queues.delete(name);
        return new Response("{", { status: 200 });
      },
      "an oversized body": (world, name) => {
        world.queues.delete(name);
        return new Response(`{${" ".repeat(64 * 1024)}}`, { status: 200 });
      },
      "200 with an error": () => Response.json({ error: { code: 400 } }),
    };
    for (const [label, answer] of Object.entries(cases)) {
      test(label, async () => {
        const setup = drained();
        const name = queueName(setup.desired, cache);
        setup.world.deleteAnswer = (deleted) => answer(setup.world, deleted);
        assert.equal(await run(setup), false);
        assert.deepEqual(setup.deletes, [name]);
        const after = summary(setup.world);
        assert.equal(after.at(-1), `DELETE /${name}`);
      });
    }
  });

  describe("refuses unless a fresh readback is Google's exact NOT_FOUND", () => {
    const cases = {
      "the queue is still present": (world, name) => {
        world.queuePolicies.delete(name);
        return Response.json({});
      },
      "a 404 without NOT_FOUND": (world, name) => {
        world.queues.delete(name);
        world.readbackAnswer = () => Response.json({ error: { code: 404 } }, { status: 404 });
        return Response.json({});
      },
      "a 403 readback": (world, name) => {
        world.queues.delete(name);
        world.readbackAnswer = () => Response.json({ error: { code: 403 } }, { status: 403 });
        return Response.json({});
      },
      "a redirected readback": (world, name) => {
        world.queues.delete(name);
        world.readbackAnswer = () => new Response(null, { status: 302, headers: { Location: "https://example.test" } });
        return Response.json({});
      },
      "a lost readback": (world, name) => {
        world.queues.delete(name);
        world.readbackAnswer = () => {
          throw new TypeError("socket hang up");
        };
        return Response.json({});
      },
      "a malformed readback": (world, name) => {
        world.queues.delete(name);
        world.readbackAnswer = () => new Response("not json", { status: 404 });
        return Response.json({});
      },
    };
    for (const [label, answer] of Object.entries(cases)) {
      test(label, async () => {
        const setup = drained();
        const name = queueName(setup.desired, cache);
        setup.world.deleteAnswer = (deleted) => answer(setup.world, deleted);
        const request = setup.world.request;
        let deleted = false;
        setup.world.request = async (input, options = {}) => {
          if (options.method === "DELETE") {
            deleted = true;
            return request(input, options);
          }
          if (deleted && setup.world.readbackAnswer) {
            setup.world.calls.push({ url: String(input), options });
            return setup.world.readbackAnswer();
          }
          return request(input, options);
        };
        assert.equal(await run(setup), false);
        assert.deepEqual(setup.deletes, [name]);
        assert.deepEqual(summary(setup.world).slice(-2), [`DELETE /${name}`, `GET /${name}`]);
      });
    }
  });

  test("never throws, even when every request fails", async () => {
    const setup = drained();
    const result = await run(setup, {
      request: async () => {
        throw new Error("offline");
      },
    });
    assert.equal(result, false);
  });
});

for (const [drift, change] of [
  ["a new policy generation", (queue, policy) => { policy.etag = "AgQ="; }],
  ["a producer grant", (queue, policy) => { policy.bindings = [{ role: "roles/cloudtasks.enqueuer", members: ["allUsers"] }]; }],
  ["a new task target", (queue) => { queue.httpTarget = {}; }],
  ["a paused queue", (queue) => { queue.state = "PAUSED"; }],
]) {
  test("no queue deletion if authorization overlaps " + drift, async () => {
    const setup = drained();
    const name = queueName(setup.desired, cache);
    assert.equal(await run(setup, {
      authorize: () => {
        change(setup.world.queues.get(name), setup.world.queuePolicies.get(name));
        return true;
      },
    }), false);
    assert.deepEqual(setup.deletes, []);
  });
}
