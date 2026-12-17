import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { memberRow } from "./foundation-grants.test-utils.mjs";
import { accessToken, desiredFor, now, stack } from "./queue.test-utils.mjs";
import {
  readClosedApiGrants,
  readPreviewServiceGrants,
  verifyLiveClosedApiGrants,
  verifyLiveServiceGrants,
} from "./service-grants.mjs";
import {
  closeApi,
  closedServicePolicy,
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

const workers = roles.filter((role) => role !== "api");
const runOrigin = "https://run.googleapis.com";

/** One PR with a closed API and a sibling PR whose API stays open. */
const closedSetup = () => {
  const fixture = setup();
  closeApi(fixture.world, fixture.desired);
  fixture.read = (change = {}) =>
    readClosedApiGrants({ desired: fixture.desired, accessToken, request: fixture.world.request, now, ...change });
  return fixture;
};

const closedExpected = ({ world, desired }) => ({
  generations: Object.fromEntries(workers.map((role) => {
    const { logicalId } = serviceGrantRoles[role];
    return [logicalId, world.objects.get(serviceGrantKey(desired, logicalId)).generation];
  })),
  policies: Object.fromEntries(roles.map((role) =>
    [role, role === "api" ? closedServicePolicy().etag : servicePolicy(desired, role).etag])),
});

/** Live etags keyed by the three invoker logical IDs, as a receipt records them. */
const recordedPolicies = (fixture) => Object.fromEntries(roles.map((role) =>
  [serviceGrantRoles[role].logicalId, fixture.policy(role).etag]));

/** Changes that must make a closed-API proof refuse, whether settled or live. */
const closedPolicyRefusals = [
  ["an API invoker binding", ({ policy, desired }) => {
    policy("api").bindings = [{ role: "roles/run.invoker", members: [serviceGrant(desired, "api").member] }];
  }],
  ["a public API invoker", ({ policy }) => {
    policy("api").bindings = [{ role: "roles/run.invoker", members: ["allUsers"] }];
  }],
  ["a conditional API binding", ({ policy }) => {
    policy("api").bindings = [{ role: "roles/run.invoker", members: ["allUsers"], condition: { expression: "false" } }];
  }],
  ["an unrelated API role", ({ policy }) => {
    policy("api").bindings = [{ role: "roles/run.viewer", members: ["user:someone@example.invalid"] }];
  }],
  ["a malformed API bindings list", ({ policy }) => { policy("api").bindings = {}; }],
  ["null API bindings", ({ policy }) => { policy("api").bindings = null; }],
  ["an empty API binding", ({ policy }) => { policy("api").bindings = [{}]; }],
  ["API audit configs", ({ policy }) => { policy("api").auditConfigs = []; }],
  ["an extra API policy key", ({ policy }) => { policy("api").kind = "x"; }],
  ["an opaque API version", ({ policy }) => { policy("api").version = 2; }],
  ["API version zero", ({ policy }) => { policy("api").version = 0; }],
  ["a missing API etag", ({ policy }) => { delete policy("api").etag; }],
  ["a non-canonical API etag", ({ policy }) => { policy("api").etag = "AQIDBB=="; }],
  ["an absent API policy", ({ world, desired }) => world.policies.delete(serviceGrant(desired, "api").name)],
  ["a worker closed", ({ world, desired }) =>
    world.policies.set(serviceGrant(desired, "tasks-worker").name, closedServicePolicy())],
  ["a worker with no binding", ({ policy }) => { policy("scheduler-worker").bindings = []; }],
  ["a worker policy missing", ({ world, desired }) => world.policies.delete(serviceGrant(desired, "scheduler-worker").name)],
  ["an extra worker member", ({ policy, sibling }) => {
    policy("tasks-worker").bindings[0].members.push(serviceGrant(sibling, "tasks-worker").member);
  }],
  ["a worker conditional binding", ({ policy }) => {
    policy("tasks-worker").bindings[0].condition = { expression: "true" };
  }],
  ["a non-canonical worker etag", ({ policy }) => { policy("tasks-worker").etag = "AQIDBB=="; }],
  ["an API binding that appears during the reads", ({ world, policy, desired }) => {
    let seen = 0;
    world.hooks.push((url) => {
      if (url.origin === runOrigin && ++seen === 1) {
        policy("api").bindings = [{ role: "roles/run.invoker", members: [serviceGrant(desired, "api").member] }];
      }
    });
    // Read the API last so the change lands before its policy is fetched.
    const inner = world.request;
    world.request = async (input, options) => {
      if (new URL(input).origin === runOrigin && input.includes(serviceGrant(desired, "api").name)) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return inner(input, options);
    };
  }],
  ["a provider error", ({ world }) => {
    const inner = world.request;
    world.request = async (input, options) => new URL(input).origin === runOrigin
      ? Response.json({ error: { code: 403, status: "PERMISSION_DENIED" } }, { status: 403 })
      : inner(input, options);
  }],
  ["a transport failure", ({ world }) => {
    const inner = world.request;
    world.request = async (input, options) => {
      if (new URL(input).origin === runOrigin) throw new Error(`leak ${accessToken}`);
      return inner(input, options);
    };
  }],
  ["a redirect", ({ world }) => {
    const inner = world.request;
    world.request = async (input, options) => new URL(input).origin === runOrigin
      ? new Response(null, { status: 302, headers: { location: "https://example.invalid/" } })
      : inner(input, options);
  }],
  ["a non-JSON policy", ({ world }) => {
    const inner = world.request;
    world.request = async (input, options) => new URL(input).origin === runOrigin
      ? new Response("<html>", { status: 200, headers: { "content-type": "text/html" } })
      : inner(input, options);
  }],
];

describe("readClosedApiGrants", () => {
  test("pins both worker rows, the API row's absence and all three policy etags", async () => {
    const fixture = closedSetup();
    const result = await fixture.read();
    assert.deepEqual(result, closedExpected(fixture));
    assert.deepEqual(Object.keys(result), ["generations", "policies"]);
    assert.deepEqual(Object.keys(result.generations), workers.map((role) => serviceGrantRoles[role].logicalId));
    assert.deepEqual(Object.keys(result.policies), roles);
    for (const value of [result, result.generations, result.policies]) {
      assert.equal(Object.getPrototypeOf(value), Object.prototype);
    }
  });

  test("accepts an empty API bindings list and each unconditional version", async () => {
    for (const version of [1, 3, undefined]) {
      for (const bindings of [undefined, []]) {
        const fixture = closedSetup();
        const api = fixture.policy("api");
        if (version === undefined) delete api.version;
        else api.version = version;
        if (bindings) api.bindings = bindings;
        assert.deepEqual(await fixture.read(), closedExpected(fixture));
      }
    }
  });

  test("sends only bounded GETs for its own stage and services, never a sibling's", async () => {
    const fixture = closedSetup();
    assert.notEqual(await fixture.read(), undefined);
    const prefix = `${stack}/${fixture.desired.environment_id}/`;
    const policies = new Set(roles.map((role) => policyUrl(serviceGrant(fixture.desired, role).name)));
    const seen = new Set();
    for (const { url, options } of fixture.world.calls) {
      assert.equal(options.method, "GET");
      assert.equal(options.body, undefined);
      assert.equal(options.redirect, "error");
      assert.ok(options.signal instanceof AbortSignal);
      assert.ok(!url.includes(fixture.sibling.environment_id), url);
      const parsed = new URL(url);
      if (parsed.origin === runOrigin) {
        assert.ok(policies.has(url), url);
        seen.add(url);
        continue;
      }
      assert.equal(parsed.origin, "https://storage.googleapis.com");
      const key = parsed.searchParams.get("prefix") ?? decodeURIComponent(parsed.pathname.split("/o/")[1]);
      assert.ok(key.startsWith(prefix), key);
    }
    assert.equal(seen.size, roles.length);
    // The absent API row is listed at both sightings and never fetched.
    const apiKey = fixture.key("api");
    const listings = fixture.world.calls.filter(({ url }) => new URL(url).searchParams.get("prefix") === apiKey);
    assert.equal(listings.length, 2);
    assert.ok(!fixture.world.calls.some(({ url }) => new URL(url).pathname.endsWith(`/o/${encodeURIComponent(apiKey)}`)));
  });

  for (const [name, change] of [
    ...closedPolicyRefusals,
    // Stage rows.
    ["a residual API row", ({ world, desired }) => {
      const { logicalId } = serviceGrantRoles.api;
      world.putObject(serviceGrantKey(desired, logicalId), memberRow(logicalId, serviceGrant(desired, "api")));
    }],
    ["a foreign API row", ({ world, desired, sibling }) => {
      const { logicalId } = serviceGrantRoles.api;
      world.putObject(serviceGrantKey(desired, logicalId), memberRow(logicalId, serviceGrant(sibling, "api")));
    }],
    ["an API row that appears during the reads", ({ world, desired }) => world.hooks.push((url) => {
      if (url.origin === runOrigin) {
        const { logicalId } = serviceGrantRoles.api;
        world.putObject(serviceGrantKey(desired, logicalId), memberRow(logicalId, serviceGrant(desired, "api")));
      }
    })],
    ["a missing worker row", ({ world, key }) => world.objects.delete(key("tasks-worker"))],
    ["a sibling's worker row copied in", ({ world, key, sibling }) => {
      const { logicalId } = serviceGrantRoles["scheduler-worker"];
      world.putObject(key("scheduler-worker"), memberRow(logicalId, serviceGrant(sibling, "scheduler-worker")));
    }],
    ["an in-flight worker row", ({ row }) => { row("tasks-worker").status = "updating"; }],
    ["a worker row rewritten during the reads", ({ world, key }) => {
      let moved = false;
      world.hooks.push((url) => {
        if (!moved && url.searchParams.get("alt") === "media") {
          moved = true;
          world.putObject(key("tasks-worker"), world.objects.get(key("tasks-worker")).body);
        }
      });
    }],
    ["a worker row deleted during the reads", ({ world, key }) => world.hooks.push((url) => {
      if (url.origin === runOrigin) world.objects.delete(key("scheduler-worker"));
    })],
    // Lease.
    ["a live lease", ({ world, desired }) =>
      world.putObject(serviceGrantKey(desired, "__lease__"), { token: "t", expiresAt: now() + 1 })],
    ["a migrated stage", ({ world, desired }) =>
      world.putObject(serviceGrantKey(desired, "__lease__"), { token: "migrated:dynamodb", expiresAt: 0 })],
    ["a lease taken during the reads", ({ world, desired }) => world.hooks.push((url) => {
      if (url.origin === runOrigin) {
        world.putObject(serviceGrantKey(desired, "__lease__"), { token: "t", expiresAt: now() + 1 });
      }
    })],
  ]) test(`refuses ${name}`, async () => {
    const fixture = closedSetup();
    change(fixture);
    assert.equal(await fixture.read(), undefined);
  });

  test("refuses an open API", async () => {
    const fixture = setup();
    assert.equal(await readClosedApiGrants({ desired: fixture.desired, accessToken, request: fixture.world.request, now }), undefined);
  });

  test("a sibling's open or broken grants do not affect this PR", async () => {
    const fixture = closedSetup();
    const { world, sibling } = fixture;
    world.policies.get(serviceGrant(sibling, "tasks-worker").name).bindings.push({ role: "roles/run.invoker", members: ["allUsers"] });
    world.putObject(serviceGrantKey(sibling, "__lease__"), { token: "t", expiresAt: now() + 1 });
    assert.deepEqual(await fixture.read(), closedExpected(fixture));
  });

  test("refuses input other than exactly its options, and sends nothing", async () => {
    const fixture = closedSetup();
    const { desired, world } = fixture;
    for (const options of [
      undefined,
      null,
      [],
      { desired, accessToken, request: world.request, now, extra: true },
      { desired, accessToken, request: world.request, now, policyUrl: "https://example.invalid/" },
      { desired, accessToken, request: world.request, now: undefined },
      { desired, accessToken, request: world.request, now: 1 },
      { desired, accessToken },
      { desired, request: world.request },
      { desired: {}, accessToken, request: world.request },
      { desired: { ...desired, environment_id: "wp-a272a6-13" }, accessToken, request: world.request },
      { desired, accessToken: "has space", request: world.request },
      { desired, accessToken, request: "fetch" },
    ]) {
      assert.equal(await readClosedApiGrants(options), undefined);
    }
    assert.equal(world.calls.length, 0);
    assert.deepEqual(await readClosedApiGrants({ desired, accessToken, request: world.request }), closedExpected(fixture));
  });
});

describe("verifyLiveClosedApiGrants", () => {
  const verify = (fixture, policies = recordedPolicies(fixture), change = {}) => verifyLiveClosedApiGrants(
    { desired: fixture.desired, accessToken, request: fixture.world.request, now, ...change }, policies
  );

  test("matches all three live etags against the receipt without reading state", async () => {
    const fixture = closedSetup();
    // A live lease is the caller's own: this proof must not read it.
    fixture.world.putObject(serviceGrantKey(fixture.desired, "__lease__"), { token: "t", expiresAt: now() + 1 });
    const policies = recordedPolicies(fixture);
    const saved = structuredClone(policies);
    assert.equal(await verify(fixture, policies), true);
    assert.deepEqual(policies, saved);
    const urls = fixture.world.calls.map(({ url }) => url);
    assert.deepEqual(new Set(urls), new Set(roles.map((role) => policyUrl(serviceGrant(fixture.desired, role).name))));
    assert.equal(urls.length, roles.length);
    for (const { options } of fixture.world.calls) {
      assert.equal(options.method, "GET");
      assert.equal(options.body, undefined);
    }
  });

  test("ignores receipt entries outside the three invoker grants", async () => {
    const fixture = closedSetup();
    assert.equal(await verify(fixture, { ...recordedPolicies(fixture), PreviewEnvironmentFrontendInvoker: "AQIDBA==" }), true);
  });

  test("accepts an empty API bindings list", async () => {
    const fixture = closedSetup();
    fixture.policy("api").bindings = [];
    assert.equal(await verify(fixture), true);
  });

  for (const [name, change] of closedPolicyRefusals) test(`refuses ${name}`, async () => {
    const fixture = closedSetup();
    const policies = recordedPolicies(fixture);
    change(fixture);
    assert.equal(await verify(fixture, policies), false);
  });

  for (const role of roles) {
    test(`refuses a mismatched ${role} etag`, async () => {
      const fixture = closedSetup();
      const policies = recordedPolicies(fixture);
      policies[serviceGrantRoles[role].logicalId] = "AQIDBA==";
      assert.equal(await verify(fixture, policies), false);
    });

    test(`refuses a receipt without the ${role} etag`, async () => {
      const fixture = closedSetup();
      const policies = recordedPolicies(fixture);
      delete policies[serviceGrantRoles[role].logicalId];
      assert.equal(await verify(fixture, policies), false);
      assert.equal(await verify(fixture, Object.setPrototypeOf(policies, recordedPolicies(fixture))), false);
    });
  }

  test("refuses receipts keyed by service role", async () => {
    const fixture = closedSetup();
    assert.equal(await verify(fixture, Object.fromEntries(roles.map((role) => [role, fixture.policy(role).etag]))), false);
  });

  test("refuses a malformed receipt", async () => {
    const fixture = closedSetup();
    const options = { desired: fixture.desired, accessToken, request: fixture.world.request, now };
    for (const policies of [undefined, null, [], "x", 1]) {
      assert.equal(await verifyLiveClosedApiGrants(options, policies), false);
    }
  });

  test("refuses an open API with the same etag", async () => {
    const fixture = setup();
    fixture.policy("api").etag = closedServicePolicy().etag;
    assert.equal(await verify(fixture), false);
  });

  test("refuses input other than exactly its options, and sends nothing", async () => {
    const fixture = closedSetup();
    const { desired, world } = fixture;
    const policies = recordedPolicies(fixture);
    for (const options of [
      undefined,
      null,
      { desired, accessToken, request: world.request, now, extra: true },
      { desired, accessToken, request: world.request, now, policyUrl: "https://example.invalid/" },
      { desired, accessToken, request: world.request, now: 1 },
      { desired: {}, accessToken, request: world.request },
      { desired: { ...desired, environment_id: "wp-a272a6-13" }, accessToken, request: world.request },
      { desired, accessToken: "has space", request: world.request },
      { desired, accessToken, request: "fetch" },
    ]) {
      assert.equal(await verifyLiveClosedApiGrants(options, policies), false);
    }
    assert.equal(world.calls.length, 0);
  });
});

describe("open service grants stay strict", () => {
  test("verifyLiveServiceGrants matches an open stage's receipt", async () => {
    const fixture = setup();
    const options = { desired: fixture.desired, accessToken, request: fixture.world.request, now };
    assert.equal(await verifyLiveServiceGrants(options, recordedPolicies(fixture)), true);
  });

  test("neither open proof accepts a closed API, even given extra arguments", async () => {
    const fixture = closedSetup();
    const options = { desired: fixture.desired, accessToken, request: fixture.world.request, now };
    const policies = recordedPolicies(fixture);
    assert.equal(await readPreviewServiceGrants(options, true), undefined);
    assert.equal(await readPreviewServiceGrants(options, { closedApi: true }), undefined);
    assert.equal(await verifyLiveServiceGrants(options, policies), false);
    assert.equal(await verifyLiveServiceGrants(options, policies, true), false);
    assert.equal(await verifyLiveServiceGrants(options, policies, { closedApi: true }), false);
  });

  test("verifyLiveServiceGrants refuses a receipt entry inherited from a prototype", async () => {
    const fixture = setup();
    const options = { desired: fixture.desired, accessToken, request: fixture.world.request, now };
    assert.equal(await verifyLiveServiceGrants(options, Object.create(recordedPolicies(fixture))), false);
  });
});
