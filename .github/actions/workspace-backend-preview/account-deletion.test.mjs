import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { previewAccountLogicalIds } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { deleteRetiredPreviewAccount } from "./account-deletion.mjs";
import { accountFor, principalIndex, uniqueIdFor } from "./account.test-utils.mjs";
import { accessToken, desiredFor } from "./queue.test-utils.mjs";

// A synthetic sandbox of service accounts and their direct IAM policies.
// Nothing here reaches Google.
const roles = Object.keys(previewAccountLogicalIds);
const accountsApi = "https://iam.googleapis.com/v1/projects/deskohub-workspace-sandbox/serviceAccounts/";
const emptyEtag = "ACAB";

const notFound = () =>
  Response.json({ error: { code: 404, status: "NOT_FOUND", message: "missing" } }, { status: 404 });

const sandbox = () => {
  // By email: the live account and its direct policy.
  const accounts = new Map();
  const calls = [];
  // Replaces the sandbox's answer for one call when it returns a Response.
  let intercept = () => undefined;
  const deploy = (desired) => {
    for (const role of roles) {
      const live = accountFor(desired, role, principalIndex(desired, role));
      accounts.set(live.email, { live, policy: { version: 1, etag: emptyEtag } });
    }
  };
  const answer = (method, path) => {
    const policyMatch = /^([^/:]+):getIamPolicy$/.exec(path);
    if (method === "POST" && policyMatch) {
      const entry = accounts.get(decodeURIComponent(policyMatch[1]));
      return entry ? Response.json(entry.policy) : notFound();
    }
    if (method === "GET" && /^[^/:]+$/.test(path)) {
      const entry = accounts.get(decodeURIComponent(path));
      return entry ? Response.json(entry.live) : notFound();
    }
    if (method === "DELETE" && /^[0-9]+$/.test(path)) {
      for (const [email, { live }] of accounts) {
        if (live.uniqueId === path) {
          accounts.delete(email);
          return Response.json({});
        }
      }
      return notFound();
    }
    return new Response(null, { status: 400 });
  };
  const request = async (input, init) => {
    const url = String(input);
    calls.push({ url, init });
    const response = await intercept({ url, method: init.method, index: calls.length - 1 });
    if (response !== undefined) return response;
    if (!url.startsWith(accountsApi)) return new Response(null, { status: 400 });
    const [path, query] = url.slice(accountsApi.length).split("?");
    if (path.endsWith(":getIamPolicy") && query !== "options.requestedPolicyVersion=3") {
      return new Response(null, { status: 400 });
    }
    if (!path.endsWith(":getIamPolicy") && query !== undefined) return new Response(null, { status: 400 });
    return answer(init.method, path);
  };
  return {
    accounts,
    calls,
    request,
    deploy,
    intercept: (fn) => {
      intercept = fn;
    },
  };
};

const emailOf = (desired, role) => desired.resources.service_accounts[role];
const uniqueIdOf = (desired, role) => uniqueIdFor(principalIndex(desired, role));

const deployed = (pr = 101) => {
  const world = sandbox();
  const desired = desiredFor(pr);
  world.deploy(desired);
  return { world, desired };
};

const optionsFor = (world, desired, role, overrides = {}) => {
  const authorizations = [];
  return {
    authorizations,
    options: {
      desired,
      role,
      uniqueId: uniqueIdOf(desired, role),
      policyEtag: emptyEtag,
      accessToken,
      request: world.request,
      authorize: async (...args) => {
        authorizations.push(args);
        return true;
      },
      ...overrides,
    },
  };
};

const identityUrl = (desired, role) => `${accountsApi}${encodeURIComponent(emailOf(desired, role))}`;
const policyUrl = (desired, role) =>
  `${identityUrl(desired, role)}:getIamPolicy?options.requestedPolicyVersion=3`;
const deleteUrl = (desired, role) => `${accountsApi}${uniqueIdOf(desired, role)}`;

/** The full exchange of one successful deletion, in order. */
const expectedCalls = (desired, role) => [
  ["GET", identityUrl(desired, role)],
  ["POST", policyUrl(desired, role)],
  ["POST", policyUrl(desired, role)],
  ["GET", identityUrl(desired, role)],
  ["DELETE", deleteUrl(desired, role)],
  ["GET", identityUrl(desired, role)],
];

const exchange = (world) => world.calls.map(({ url, init }) => [init.method, url]);
const deletes = (world) => world.calls.filter(({ init }) => init.method === "DELETE");

describe("deleteRetiredPreviewAccount", () => {
  describe("deletes each role's pinned account once", () => {
    for (const role of roles) {
      test(role, async () => {
        const { world, desired } = deployed();
        const { options, authorizations } = optionsFor(world, desired, role);
        assert.equal(await deleteRetiredPreviewAccount(options), true);
        assert.deepEqual(exchange(world), expectedCalls(desired, role));
        assert.deepEqual(authorizations, [[]]);
        assert.equal(world.accounts.has(emailOf(desired, role)), false);
        for (const other of roles.filter((name) => name !== role)) {
          assert.equal(world.accounts.has(emailOf(desired, other)), true);
        }
      });
    }
  });

  test("authorizes only between the first and second policy reads", async () => {
    const { world, desired } = deployed();
    const seen = [];
    const { options } = optionsFor(world, desired, "worker", {
      authorize: () => {
        seen.push(exchange(world).length);
        return true;
      },
    });
    assert.equal(await deleteRetiredPreviewAccount(options), true);
    assert.deepEqual(seen, [2]);
  });

  test("sends bounded, unredirected requests with the token and no body", async () => {
    const { world, desired } = deployed();
    const { options } = optionsFor(world, desired, "api");
    assert.equal(await deleteRetiredPreviewAccount(options), true);
    for (const { init } of world.calls) {
      assert.equal(init.body, undefined);
      assert.equal(init.redirect, "error");
      assert.equal(init.headers.Authorization, `Bearer ${accessToken}`);
      assert.ok(init.signal instanceof AbortSignal);
    }
  });

  test("never deletes by email or across projects", async () => {
    const { world, desired } = deployed();
    const { options } = optionsFor(world, desired, "tasks-invoker");
    assert.equal(await deleteRetiredPreviewAccount(options), true);
    const [call] = deletes(world);
    assert.match(call.url, /^https:\/\/iam\.googleapis\.com\/v1\/projects\/deskohub-workspace-sandbox\/serviceAccounts\/[1-9][0-9]*$/);
  });

  test("accepts equivalent empty policy forms", async () => {
    for (const policy of [{ etag: emptyEtag }, { version: 3, etag: emptyEtag, bindings: [] }, { version: 0, etag: emptyEtag }]) {
      const { world, desired } = deployed();
      world.accounts.get(emailOf(desired, "api")).policy = policy;
      const { options } = optionsFor(world, desired, "api");
      assert.equal(await deleteRetiredPreviewAccount(options), true);
    }
  });

  describe("refuses invalid input before any request", () => {
    const desired = desiredFor(101);
    const foreign = structuredClone(desired);
    foreign.resources.project = "deskohub-workspace-production";
    const renamed = structuredClone(desired);
    renamed.resources.service_accounts.api = emailOf(desiredFor(102), "api");
    const cases = [
      ["no options", () => undefined],
      ["an array", () => []],
      ["a missing option", ({ authorize: _, ...rest }) => rest],
      ["an extra option", (options) => ({ ...options, project: "deskohub-workspace-sandbox" })],
      ["a non-canonical stage", (options) => ({ ...options, desired: foreign })],
      ["another PR's email for the role", (options) => ({ ...options, desired: renamed })],
      ["an unknown role", (options) => ({ ...options, role: "API" })],
      ["an inherited role name", (options) => ({ ...options, role: "toString" })],
      ["a prototype role name", (options) => ({ ...options, role: "__proto__" })],
      ["a logical ID for a role", (options) => ({ ...options, role: previewAccountLogicalIds.api })],
      ["a numeric unique ID", (options) => ({ ...options, uniqueId: Number(options.uniqueId) })],
      ["an email for the unique ID", (options) => ({ ...options, uniqueId: emailOf(desired, "api") })],
      ["a wildcard unique ID", (options) => ({ ...options, uniqueId: "-" })],
      ["a star unique ID", (options) => ({ ...options, uniqueId: "*" })],
      ["a zero-padded unique ID", (options) => ({ ...options, uniqueId: `0${options.uniqueId}` })],
      ["a unique ID with a path", (options) => ({ ...options, uniqueId: `${options.uniqueId}/keys/1` })],
      ["an empty unique ID", (options) => ({ ...options, uniqueId: "" })],
      ["a missing policy etag", (options) => ({ ...options, policyEtag: undefined })],
      ["a non-canonical policy etag", (options) => ({ ...options, policyEtag: "ACA" })],
      ["a symbol", (options) => ({...options, [Symbol("extra")]: 1})],
      ["an accessor", (options) => ({...options, get role(){return options.role;}})],
      ["an invalid access token", (options) => ({ ...options, accessToken: "bad token" })],
      ["a missing request", (options) => ({ ...options, request: undefined })],
      ["a non-function authorize", (options) => ({ ...options, authorize: true })],
      [
        "a throwing option getter",
        (options) => {
          const copy = { ...options };
          Object.defineProperty(copy, "role", { enumerable: true, get: () => { throw new Error("boom"); } });
          return copy;
        },
      ],
    ];
    for (const [description, change] of cases) {
      test(description, async () => {
        const world = sandbox();
        world.deploy(desired);
        const { options, authorizations } = optionsFor(world, desired, "api");
        assert.equal(await deleteRetiredPreviewAccount(change(options)), false);
        assert.deepEqual(world.calls, []);
        assert.deepEqual(authorizations, []);
      });
    }
  });

  test("snapshots its input synchronously", async () => {
    const { world, desired } = deployed();
    const sibling = desiredFor(102);
    world.deploy(sibling);
    const { options } = optionsFor(world, desired, "worker");
    const pending = deleteRetiredPreviewAccount(options);
    options.role = "api";
    options.uniqueId = uniqueIdOf(sibling, "worker");
    desired.resources.service_accounts.worker = emailOf(sibling, "worker");
    assert.equal(await pending, true);
    const original = desiredFor(101);
    assert.deepEqual(exchange(world), expectedCalls(original, "worker"));
    assert.equal(world.accounts.has(emailOf(sibling, "worker")), true);
  });

  describe("same-head siblings", () => {
    test("deletes only its own account and leaves the sibling's", async () => {
      const { world, desired } = deployed(101);
      const sibling = desiredFor(102);
      world.deploy(sibling);
      assert.equal(desired.version.head_sha, sibling.version.head_sha);
      const { options } = optionsFor(world, desired, "frontend-invoker");
      assert.equal(await deleteRetiredPreviewAccount(options), true);
      for (const role of roles) assert.equal(world.accounts.has(emailOf(sibling, role)), true);
      for (const { url } of world.calls) {
        assert.equal(url.includes(encodeURIComponent(emailOf(sibling, "frontend-invoker"))), false);
        assert.equal(url.includes(uniqueIdOf(sibling, "frontend-invoker")), false);
      }
    });

    test("refuses the sibling's unique ID pinned for its own role", async () => {
      const { world, desired } = deployed(101);
      const sibling = desiredFor(102);
      world.deploy(sibling);
      const { options, authorizations } = optionsFor(world, desired, "api", { uniqueId: uniqueIdOf(sibling, "api") });
      assert.equal(await deleteRetiredPreviewAccount(options), false);
      assert.deepEqual(exchange(world), [["GET", identityUrl(desired, "api")]]);
      assert.deepEqual(authorizations, []);
      assert.equal(world.accounts.size, roles.length * 2);
    });

    test("refuses the sibling's account at its own email", async () => {
      const { world, desired } = deployed(101);
      const sibling = desiredFor(102);
      const entry = world.accounts.get(emailOf(desired, "api"));
      entry.live = { ...entry.live, description: accountFor(sibling, "api", 0).description };
      const { options, authorizations } = optionsFor(world, desired, "api");
      assert.equal(await deleteRetiredPreviewAccount(options), false);
      assert.deepEqual(authorizations, []);
      assert.equal(deletes(world).length, 0);
    });
  });

  describe("refuses before authorization", () => {
    const cases = [
      ["another unique ID at the email", (entry) => { entry.live = { ...entry.live, uniqueId: "999" }; }],
      ["a disabled account", (entry) => { entry.live = { ...entry.live, disabled: true }; }],
      ["another project", (entry) => { entry.live = { ...entry.live, projectId: "other" }; }],
      ["a policy with a binding", (entry) => {
        entry.policy = { ...entry.policy, bindings: [{ role: "roles/iam.serviceAccountUser", members: ["user:a@example.com"] }] };
      }],
      ["a policy with an empty-member binding", (entry) => {
        entry.policy = { ...entry.policy, bindings: [{ role: "roles/iam.serviceAccountUser", members: [] }] };
      }],
      ["another policy etag", (entry) => { entry.policy = { ...entry.policy, etag: "BwYA" }; }],
      ["a policy without an etag", (entry) => { entry.policy = { version: 1 }; }],
      ["an unexpected policy field", (entry) => { entry.policy = { ...entry.policy, auditConfigs: [] }; }],
      ["an unknown policy version", (entry) => { entry.policy = { ...entry.policy, version: 2 }; }],
    ];
    for (const [description, change] of cases) {
      test(description, async () => {
        const { world, desired } = deployed();
        change(world.accounts.get(emailOf(desired, "scheduler-invoker")));
        const { options, authorizations } = optionsFor(world, desired, "scheduler-invoker");
        assert.equal(await deleteRetiredPreviewAccount(options), false);
        assert.deepEqual(authorizations, []);
        assert.equal(deletes(world).length, 0);
      });
    }

    test("a missing account", async () => {
      const { world, desired } = deployed();
      world.accounts.delete(emailOf(desired, "api"));
      const { options, authorizations } = optionsFor(world, desired, "api");
      assert.equal(await deleteRetiredPreviewAccount(options), false);
      assert.deepEqual(exchange(world), [["GET", identityUrl(desired, "api")]]);
      assert.deepEqual(authorizations, []);
    });

    for (const [description, response] of [
      ["a failed identity read", () => new Response(null, { status: 500 })],
      ["a forbidden identity read", () => Response.json({ error: { code: 403, status: "PERMISSION_DENIED" } }, { status: 403 })],
      ["a loose identity NOT_FOUND", () => new Response(null, { status: 404 })],
      ["a redirected identity read", () => new Response(null, { status: 302, headers: { Location: "https://example.com" } })],
      ["a thrown identity read", () => { throw new TypeError("network"); }],
    ]) {
      test(description, async () => {
        const { world, desired } = deployed();
        world.intercept(({ index }) => (index === 0 ? response() : undefined));
        const { options, authorizations } = optionsFor(world, desired, "api");
        assert.equal(await deleteRetiredPreviewAccount(options), false);
        assert.equal(world.calls.length, 1);
        assert.deepEqual(authorizations, []);
      });
    }

    for (const [description, response] of [
      ["a failed policy read", () => new Response(null, { status: 500 })],
      ["a policy NOT_FOUND", notFound],
      ["a non-JSON policy", () => new Response("not json", { status: 200 })],
    ]) {
      test(description, async () => {
        const { world, desired } = deployed();
        world.intercept(({ index }) => (index === 1 ? response() : undefined));
        const { options, authorizations } = optionsFor(world, desired, "api");
        assert.equal(await deleteRetiredPreviewAccount(options), false);
        assert.equal(world.calls.length, 2);
        assert.deepEqual(authorizations, []);
      });
    }
  });

  describe("revoked authority", () => {
    const cases = [
      ["false", () => false],
      ["a truthy non-boolean", () => "true"],
      ["one", () => 1],
      ["undefined", () => undefined],
      ["a boxed true", () => Object(true)],
      ["a rejection", async () => { throw new Error("revoked"); }],
      ["a synchronous throw", () => { throw new Error("revoked"); }],
    ];
    for (const [description, authorize] of cases) {
      test(description, async () => {
        const { world, desired } = deployed();
        let count = 0;
        const { options } = optionsFor(world, desired, "worker", {
          authorize: () => {
            count += 1;
            return authorize();
          },
        });
        assert.equal(await deleteRetiredPreviewAccount(options), false);
        assert.equal(count, 1);
        assert.deepEqual(exchange(world), expectedCalls(desired, "worker").slice(0, 2));
        assert.equal(world.accounts.has(emailOf(desired, "worker")), true);
      });
    }
  });

  describe("drift during authorization stops before DELETE", () => {
    const cases = [
      ["a recreated account with another unique ID", (entry) => { entry.live = { ...entry.live, uniqueId: "999" }; }],
      ["a disabled account", (entry) => { entry.live = { ...entry.live, disabled: true }; }],
      ["a changed ownership marker", (entry) => { entry.live = { ...entry.live, description: "" }; }],
      ["a new binding", (entry) => {
        entry.policy = { ...entry.policy, bindings: [{ role: "roles/iam.serviceAccountTokenCreator", members: ["user:a@example.com"] }] };
      }],
      ["a changed empty policy etag", (entry) => { entry.policy = { etag: "BwYA" }; }],
    ];
    for (const [description, change] of cases) {
      test(description, async () => {
        const { world, desired } = deployed();
        const { options } = optionsFor(world, desired, "tasks-invoker", {
          authorize: () => {
            change(world.accounts.get(emailOf(desired, "tasks-invoker")));
            return true;
          },
        });
        assert.equal(await deleteRetiredPreviewAccount(options), false);
        assert.equal(deletes(world).length, 0);
        assert.equal(world.accounts.has(emailOf(desired, "tasks-invoker")), true);
      });
    }

    test("an account deleted meanwhile", async () => {
      const { world, desired } = deployed();
      const { options } = optionsFor(world, desired, "api", {
        authorize: () => {
          world.accounts.delete(emailOf(desired, "api"));
          return true;
        },
      });
      assert.equal(await deleteRetiredPreviewAccount(options), false);
      assert.equal(deletes(world).length, 0);
    });

    test("an account swapped between the second policy read and identity read", async () => {
      const { world, desired } = deployed();
      world.intercept(({ index }) => {
        if (index === 3) {
          const entry = world.accounts.get(emailOf(desired, "api"));
          entry.live = { ...entry.live, uniqueId: "999" };
        }
        return undefined;
      });
      const { options } = optionsFor(world, desired, "api");
      assert.equal(await deleteRetiredPreviewAccount(options), false);
      assert.equal(deletes(world).length, 0);
    });
  });

  describe("an unproven DELETE resolves false without a retry", () => {
    const cases = [
      ["a server error", () => new Response(null, { status: 500 })],
      ["a NOT_FOUND", notFound],
      ["a conflict", () => Response.json({ error: { code: 409, status: "ABORTED" } }, { status: 409 })],
      ["a non-empty body", () => Response.json({ name: "x" })],
      ["an array body", () => Response.json([])],
      ["no body", () => new Response(null, { status: 200 })],
      ["an oversized body", () => new Response(`{${" ".repeat(1024)}}`, { status: 200 })],
      ["a 204", () => new Response(null, { status: 204 })],
      ["a redirect", () => new Response(null, { status: 307, headers: { Location: "https://example.com" } })],
      ["a network failure", () => { throw new TypeError("reset"); }],
      ["a stalled body", () => new Response(new ReadableStream({ start(c) { c.error(new Error("reset")); } }), { status: 200 })],
    ];
    for (const [description, response] of cases) {
      test(description, async () => {
        const { world, desired } = deployed();
        world.intercept(({ method }) => (method === "DELETE" ? response() : undefined));
        const { options } = optionsFor(world, desired, "worker");
        assert.equal(await deleteRetiredPreviewAccount(options), false);
        assert.equal(deletes(world).length, 1);
        assert.deepEqual(exchange(world), expectedCalls(desired, "worker").slice(0, 5));
      });
    }
  });

  describe("requires Google's NOT_FOUND after DELETE", () => {
    const cases = [
      ["the account still present", (world, desired) => Response.json(world.accountsBefore.get(emailOf(desired, "api")).live)],
      ["a bare 404", () => new Response(null, { status: 404 })],
      ["a 404 of another status", () => Response.json({ error: { code: 404, status: "UNAVAILABLE" } }, { status: 404 })],
      ["a server error", () => new Response(null, { status: 500 })],
      ["a network failure", () => { throw new TypeError("reset"); }],
    ];
    for (const [description, response] of cases) {
      test(description, async () => {
        const { world, desired } = deployed();
        world.accountsBefore = new Map(world.accounts);
        world.intercept(({ index }) => (index === 5 ? response(world, desired) : undefined));
        const { options } = optionsFor(world, desired, "api");
        assert.equal(await deleteRetiredPreviewAccount(options), false);
        assert.equal(deletes(world).length, 1);
        assert.equal(world.calls.length, 6);
      });
    }
  });

  test("resolves only a boolean, never a provider detail", async () => {
    const { world, desired } = deployed();
    world.intercept(({ method }) =>
      method === "DELETE" ? Response.json({ error: { code: 500, message: "secret detail" } }, { status: 500 }) : undefined
    );
    const { options } = optionsFor(world, desired, "api");
    assert.equal(await deleteRetiredPreviewAccount(options), false);
  });
});
