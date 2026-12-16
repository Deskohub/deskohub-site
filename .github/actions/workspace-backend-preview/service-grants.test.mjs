import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { memberRow } from "./foundation-grants.test-utils.mjs";
import { accessToken, desiredFor, now, stack } from "./queue.test-utils.mjs";
import { readPreviewServiceGrants } from "./service-grants.mjs";
import {
  serviceGrant,
  serviceGrantKey,
  serviceGrantRoles,
  serviceGrantSandbox,
  servicePolicy,
} from "./service-grants.test-utils.mjs";

const roles = Object.keys(serviceGrantRoles);
const policyUrl = (name) => `https://run.googleapis.com/v2/${name}:getIamPolicy?options.requestedPolicyVersion=3`;

/** One PR and a sibling PR at the same head, both deployed in one sandbox. */
const setup = () => {
  const world = serviceGrantSandbox();
  const desired = desiredFor(12);
  const sibling = desiredFor(123);
  assert.equal(sibling.version.head_sha, desired.version.head_sha);
  world.deploy(desired);
  world.deploy(sibling);
  const fixture = {
    world,
    desired,
    sibling,
    key: (role) => serviceGrantKey(desired, serviceGrantRoles[role].logicalId),
    row: (role) => world.objects.get(fixture.key(role)).body,
    policy: (role) => world.policies.get(serviceGrant(desired, role).name),
    read: (change = {}) => readPreviewServiceGrants({ desired, accessToken, request: world.request, now, ...change }),
  };
  return fixture;
};

const expected = ({ world, desired }) => ({
  generations: Object.fromEntries(Object.values(serviceGrantRoles).map(({ logicalId }) =>
    [logicalId, world.objects.get(serviceGrantKey(desired, logicalId)).generation])),
  policies: Object.fromEntries(roles.map((role) => [role, servicePolicy(desired, role).etag])),
});

describe("readPreviewServiceGrants", () => {
  test("pins each invoker row's generation and each service policy's etag", async () => {
    const fixture = setup();
    const result = await fixture.read();
    assert.deepEqual(result, expected(fixture));
    assert.deepEqual(Object.keys(result), ["generations", "policies"]);
    assert.deepEqual(Object.keys(result.generations), Object.values(serviceGrantRoles).map(({ logicalId }) => logicalId));
    assert.deepEqual(Object.keys(result.policies), roles);
    for (const value of [result, result.generations, result.policies]) {
      assert.equal(Object.getPrototypeOf(value), Object.prototype);
    }
  });

  test("accepts version 3 and an omitted version", async () => {
    for (const version of [3, undefined]) {
      const fixture = setup();
      for (const role of roles) {
        if (version === undefined) delete fixture.policy(role).version;
        else fixture.policy(role).version = version;
      }
      assert.deepEqual(await fixture.read(), expected(fixture));
    }
  });

  test("reports each policy's own etag", async () => {
    const fixture = setup();
    fixture.policy("tasks-worker").etag = "AQIDBA==";
    assert.equal((await fixture.read()).policies["tasks-worker"], "AQIDBA==");
  });

  test("sends only bounded GETs for its own stage and services, never a sibling's", async () => {
    const fixture = setup();
    assert.notEqual(await fixture.read(), undefined);
    const prefix = `${stack}/${fixture.desired.environment_id}/`;
    const policies = new Set(roles.map((role) => policyUrl(serviceGrant(fixture.desired, role).name)));
    const seen = new Set();
    for (const { url, options } of fixture.world.calls) {
      assert.equal(options.method, "GET");
      assert.equal(options.body, undefined);
      assert.equal(options.redirect, "error");
      assert.ok(options.signal instanceof AbortSignal);
      assert.equal(options.headers.Authorization, `Bearer ${accessToken}`);
      assert.ok(!url.includes(fixture.sibling.environment_id), url);
      const parsed = new URL(url);
      if (parsed.origin === "https://run.googleapis.com") {
        assert.ok(policies.has(url), url);
        seen.add(url);
        continue;
      }
      assert.equal(parsed.origin, "https://storage.googleapis.com");
      const key = parsed.searchParams.get("prefix") ?? decodeURIComponent(parsed.pathname.split("/o/")[1]);
      assert.ok(key.startsWith(prefix), key);
    }
    assert.equal(seen.size, roles.length);
  });

  for (const [name, change] of [
    // Stage rows.
    ["a missing row", ({ world, key }) => world.objects.delete(key("api"))],
    ["a sibling's row copied in", ({ world, key, sibling }) => {
      const { logicalId } = serviceGrantRoles.api;
      world.putObject(key("api"), memberRow(logicalId, serviceGrant(sibling, "api")));
    }],
    ["a row for another role's service", ({ world, key, desired }) => {
      const { logicalId } = serviceGrantRoles.api;
      world.putObject(key("api"), memberRow(logicalId, serviceGrant(desired, "tasks-worker")));
    }],
    ["another role's invoker", ({ world, key, desired }) => {
      const { logicalId } = serviceGrantRoles["tasks-worker"];
      world.putObject(key("tasks-worker"), memberRow(logicalId, serviceGrant(desired, "tasks-worker", "scheduler-invoker")));
    }],
    ["the runtime account as invoker", ({ world, key, desired }) => {
      const { logicalId } = serviceGrantRoles.api;
      world.putObject(key("api"), memberRow(logicalId, serviceGrant(desired, "api", "api")));
    }],
    ["swapped logical IDs", ({ world, key }) => {
      const api = world.objects.get(key("api")).body;
      world.putObject(key("api"), world.objects.get(key("tasks-worker")).body);
      world.putObject(key("tasks-worker"), api);
    }],
    ["another kind", ({ row }) => { row("api").props.kind = row("api").attr.kind = "run.job"; }],
    ["another role", ({ row }) => { row("api").props.role = row("api").attr.role = "roles/run.developer"; }],
    ["props that differ from attributes", ({ row, sibling }) => {
      row("scheduler-worker").attr.member = serviceGrant(sibling, "scheduler-worker").member;
    }],
    ["an extra attribute", ({ row }) => { row("api").attr.etag = "BwYh3Q4qL8E="; }],
    ["a bound row", ({ row }) => { row("api").bindings = [{ sid: "x" }]; }],
    ["an in-flight row", ({ row }) => { row("api").status = "updating"; }],
    ["an adopted row", ({ row }) => { row("api").adopting = true; }],
    ["a namespaced row", ({ row }) => { row("api").namespace = "nested"; row("api").fqn = "nested/x"; }],
    ["a row of another resource type", ({ row }) => { row("api").resourceType = "GCP.Run.Service"; }],
    // Lease and generation drift.
    ["a live lease", ({ world, desired }) =>
      world.putObject(serviceGrantKey(desired, "__lease__"), { token: "t", expiresAt: now() + 1 })],
    ["a migrated stage", ({ world, desired }) =>
      world.putObject(serviceGrantKey(desired, "__lease__"), { token: "migrated:dynamodb", expiresAt: 0 })],
    ["a lease taken during the reads", ({ world, desired }) => world.hooks.push((url) => {
      if (url.origin === "https://run.googleapis.com") {
        world.putObject(serviceGrantKey(desired, "__lease__"), { token: "t", expiresAt: now() + 1 });
      }
    })],
    ["a row rewritten during the reads", ({ world, key }) => {
      let moved = false;
      world.hooks.push((url) => {
        if (!moved && url.searchParams.get("alt") === "media") {
          moved = true;
          world.putObject(key("tasks-worker"), world.objects.get(key("tasks-worker")).body);
        }
      });
    }],
    ["a row deleted during the reads", ({ world, key }) => world.hooks.push((url) => {
      if (url.origin === "https://run.googleapis.com") world.objects.delete(key("scheduler-worker"));
    })],
    // Live policies.
    ["an absent policy", ({ world, desired }) => world.policies.delete(serviceGrant(desired, "api").name)],
    ["no binding", ({ policy }) => { policy("api").bindings = []; }],
    ["omitted bindings", ({ policy }) => { delete policy("api").bindings; }],
    ["a sibling invoker", ({ policy, sibling }) => {
      policy("api").bindings[0].members = [serviceGrant(sibling, "api").member];
    }],
    ["an extra same-head sibling member", ({ policy, sibling }) => {
      policy("api").bindings[0].members.push(serviceGrant(sibling, "api").member);
    }],
    ["another role's invoker as member", ({ policy, desired }) => {
      policy("tasks-worker").bindings[0].members.push(serviceGrant(desired, "tasks-worker", "scheduler-invoker").member);
    }],
    ["a duplicated member", ({ policy }) => {
      const [binding] = policy("api").bindings;
      binding.members.push(binding.members[0]);
    }],
    ["a duplicated binding", ({ policy }) => {
      policy("api").bindings.push(structuredClone(policy("api").bindings[0]));
    }],
    ["a public invoker", ({ policy }) => { policy("api").bindings[0].members.push("allUsers"); }],
    ["an authenticated-public invoker", ({ policy }) => {
      policy("api").bindings.push({ role: "roles/run.invoker", members: ["allAuthenticatedUsers"] });
    }],
    ["an unrelated role", ({ policy }) => {
      policy("api").bindings.push({ role: "roles/run.viewer", members: ["user:someone@example.invalid"] });
    }],
    ["another role for the invoker", ({ policy }) => { policy("api").bindings[0].role = "roles/run.admin"; }],
    ["a conditional binding", ({ policy }) => {
      policy("api").bindings[0].condition = { title: "t", expression: "true" };
    }],
    ["a conditional duplicate", ({ policy }) => {
      policy("api").bindings.push({ ...structuredClone(policy("api").bindings[0]), condition: { expression: "true" } });
    }],
    ["an extra binding key", ({ policy }) => { policy("api").bindings[0].note = "x"; }],
    ["audit configs", ({ policy }) => { policy("api").auditConfigs = []; }],
    ["an opaque version", ({ policy }) => { policy("api").version = 2; }],
    ["version zero", ({ policy }) => { policy("api").version = 0; }],
    ["a missing etag", ({ policy }) => { delete policy("api").etag; }],
    ["a non-canonical etag", ({ policy }) => { policy("api").etag = "AQIDBB=="; }],
    ["a non-base64 etag", ({ policy }) => { policy("api").etag = "not an etag"; }],
    ["a provider error", ({ world }) => {
      const inner = world.request;
      world.request = async (input, options) => new URL(input).origin === "https://run.googleapis.com"
        ? Response.json({ error: { code: 403, status: "PERMISSION_DENIED" } }, { status: 403 })
        : inner(input, options);
    }],
    ["a transport failure", ({ world }) => {
      const inner = world.request;
      world.request = async (input, options) => {
        if (new URL(input).origin === "https://run.googleapis.com") throw new Error(`leak ${accessToken}`);
        return inner(input, options);
      };
    }],
  ]) test(`refuses ${name}`, async () => {
    const fixture = setup();
    change(fixture);
    const result = await readPreviewServiceGrants({
      desired: fixture.desired, accessToken, request: fixture.world.request, now,
    });
    assert.equal(result, undefined);
  });

  test("a sibling's broken grants do not affect this PR", async () => {
    const fixture = setup();
    const { world, sibling } = fixture;
    world.objects.delete(serviceGrantKey(sibling, serviceGrantRoles.api.logicalId));
    world.policies.get(serviceGrant(sibling, "tasks-worker").name).bindings.push({ role: "roles/run.invoker", members: ["allUsers"] });
    world.putObject(serviceGrantKey(sibling, "__lease__"), { token: "t", expiresAt: now() + 1 });
    assert.deepEqual(await fixture.read(), expected(fixture));
  });

  test("an expired lease is idle", async () => {
    const fixture = setup();
    fixture.world.putObject(serviceGrantKey(fixture.desired, "__lease__"), { token: "t", expiresAt: now() - 1 });
    assert.deepEqual(await fixture.read(), expected(fixture));
  });

  test("refuses input other than exactly its options, and sends nothing", async () => {
    const fixture = setup();
    const { desired, world } = fixture;
    for (const options of [
      undefined,
      null,
      [],
      { desired, accessToken, request: world.request, now, extra: true },
      { desired, accessToken, request: world.request, now: undefined },
      { desired, accessToken, request: world.request, now: 1 },
      { desired, accessToken },
      { desired, request: world.request },
      { accessToken, request: world.request },
      { desired: {}, accessToken, request: world.request },
      { desired: { ...desired, environment_id: "wp-a272a6-13" }, accessToken, request: world.request },
      { desired, accessToken: "", request: world.request },
      { desired, accessToken: "has space", request: world.request },
      { desired, accessToken, request: "fetch" },
    ]) {
      assert.equal(await readPreviewServiceGrants(options), undefined);
    }
    assert.equal(world.calls.length, 0);
    // `now` is optional.
    assert.deepEqual(await readPreviewServiceGrants({ desired, accessToken, request: world.request }), expected(fixture));
  });
});
