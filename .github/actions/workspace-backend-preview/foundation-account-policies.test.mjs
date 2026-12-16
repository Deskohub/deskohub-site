import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { readFoundationAccountPolicies } from "./foundation-account-policies.mjs";
import { accessToken, desiredFor, member, tasksAgent } from "./queue.test-utils.mjs";

// A synthetic sandbox of service account policies by exact email. Nothing
// here reaches Google.
const accounts = ["api", "worker", "frontend-invoker", "tasks-invoker", "scheduler-invoker"];
const iamPrefix = "https://iam.googleapis.com/v1/projects/deskohub-workspace-sandbox/serviceAccounts/";

const etags = {
  api: "BwYA",
  worker: "BwYB",
  "frontend-invoker": "BwYC",
  "tasks-invoker": "AQIDBA==",
  "scheduler-invoker": "BwYD",
};

const invokerPolicy = (desired) => ({
  version: 1,
  etag: etags["tasks-invoker"],
  bindings: [
    { role: "roles/iam.serviceAccountUser", members: [member(desired, "api"), member(desired, "worker")] },
    { role: "roles/iam.serviceAccountTokenCreator", members: [tasksAgent] },
  ],
});

const notFound = () =>
  Response.json({ error: { code: 404, status: "NOT_FOUND", message: "missing" } }, { status: 404 });

const sandbox = () => {
  const policies = new Map();
  const calls = [];
  const deploy = (desired) => {
    for (const account of accounts) {
      const email = desired.resources.service_accounts[account];
      policies.set(email, account === "tasks-invoker" ? invokerPolicy(desired) : { etag: etags[account] });
    }
  };
  const request = async (input, init) => {
    calls.push({ url: String(input), init });
    const url = new URL(input);
    const match = /^\/v1\/projects\/deskohub-workspace-sandbox\/serviceAccounts\/([^/]+):getIamPolicy$/.exec(
      url.pathname
    );
    if (url.origin !== "https://iam.googleapis.com" || init.method !== "POST" || !match) {
      return new Response(null, { status: 400 });
    }
    const policy = policies.get(decodeURIComponent(match[1]));
    return policy === undefined ? notFound() : Response.json(policy);
  };
  return { policies, calls, deploy, request };
};

const read = (world, desired, extra = {}) =>
  readFoundationAccountPolicies({ desired, accessToken, request: world.request, ...extra });

const emailOf = (desired, account) => desired.resources.service_accounts[account];

const deployed = (pr = 101) => {
  const world = sandbox();
  const desired = desiredFor(pr);
  world.deploy(desired);
  return { world, desired };
};

describe("readFoundationAccountPolicies", () => {
  test("returns each account's etag by role and reads only the five direct policies", async () => {
    const { world, desired } = deployed();
    assert.deepEqual(await read(world, desired), etags);
    assert.deepEqual(
      world.calls.map(({ url }) => url).sort(),
      accounts
        .map((account) =>
          `${iamPrefix}${encodeURIComponent(emailOf(desired, account))}:getIamPolicy?options.requestedPolicyVersion=3`
        )
        .sort()
    );
    for (const { init } of world.calls) {
      assert.equal(init.method, "POST");
      assert.equal(init.body, undefined);
      assert.equal(init.redirect, "error");
      assert.equal(init.headers.Authorization, `Bearer ${accessToken}`);
      assert.ok(init.signal instanceof AbortSignal);
    }
  });

  test("returns the role keys in canonical order", async () => {
    const { world, desired } = deployed();
    assert.deepEqual(Object.keys(await read(world, desired)), accounts);
  });

  test("accepts equivalent forms of the expected policies", async () => {
    const { world, desired } = deployed();
    world.policies.set(emailOf(desired, "api"), { etag: etags.api, bindings: [] });
    world.policies.set(emailOf(desired, "worker"), { version: 3, etag: etags.worker });
    world.policies.set(emailOf(desired, "frontend-invoker"), { version: 0, etag: etags["frontend-invoker"] });
    world.policies.set(emailOf(desired, "tasks-invoker"), {
      version: 3,
      etag: etags["tasks-invoker"],
      bindings: [
        { members: [tasksAgent], role: "roles/iam.serviceAccountTokenCreator" },
        { role: "roles/iam.serviceAccountUser", members: [member(desired, "worker"), member(desired, "api")] },
      ],
    });
    assert.deepEqual(await read(world, desired), etags);
  });

  describe("rejects any doubt about the tasks invoker's policy", () => {
    const user = "roles/iam.serviceAccountUser";
    const creator = "roles/iam.serviceAccountTokenCreator";
    const sibling = desiredFor(102);
    const cases = [
      ["no bindings", () => ({ etag: "BwU=" })],
      ["an empty bindings list", () => ({ etag: "BwU=", bindings: [] })],
      ["a missing act-as role", (d) => ({ etag: "BwU=", bindings: [invokerPolicy(d).bindings[1]] })],
      ["a missing token creator role", (d) => ({ etag: "BwU=", bindings: [invokerPolicy(d).bindings[0]] })],
      [
        "a missing runtime",
        (d) => ({ etag: "BwU=", bindings: [{ role: user, members: [member(d, "api")] }, invokerPolicy(d).bindings[1]] }),
      ],
      [
        "an invoker acting as itself",
        (d) => ({
          etag: "BwU=",
          bindings: [
            { role: user, members: [member(d, "api"), member(d, "worker"), member(d, "tasks-invoker")] },
            invokerPolicy(d).bindings[1],
          ],
        }),
      ],
      [
        "a same-head sibling's runtime",
        (d) => ({
          etag: "BwU=",
          bindings: [
            { role: user, members: [member(d, "api"), member(d, "worker"), member(sibling, "api")] },
            invokerPolicy(d).bindings[1],
          ],
        }),
      ],
      [
        "a sibling's runtimes instead of its own",
        (d) => ({ ...invokerPolicy(d), bindings: [invokerPolicy(sibling).bindings[0], invokerPolicy(d).bindings[1]] }),
      ],
      [
        "a runtime holding token creator",
        (d) => ({
          etag: "BwU=",
          bindings: [invokerPolicy(d).bindings[0], { role: creator, members: [tasksAgent, member(d, "api")] }],
        }),
      ],
      [
        "the agent holding act-as",
        (d) => ({
          etag: "BwU=",
          bindings: [
            { role: user, members: [member(d, "api"), member(d, "worker"), tasksAgent] },
            invokerPolicy(d).bindings[1],
          ],
        }),
      ],
      [
        "a public member",
        (d) => ({
          etag: "BwU=",
          bindings: [invokerPolicy(d).bindings[0], { role: creator, members: [tasksAgent, "allUsers"] }],
        }),
      ],
      [
        "a deleted principal",
        (d) => ({
          etag: "BwU=",
          bindings: [invokerPolicy(d).bindings[0], { role: creator, members: [tasksAgent, `deleted:${tasksAgent}?uid=1`] }],
        }),
      ],
      [
        "an unexpected role",
        (d) => ({ ...invokerPolicy(d), bindings: [...invokerPolicy(d).bindings, { role: "roles/owner", members: [tasksAgent] }] }),
      ],
      [
        "a conditional binding",
        (d) => ({
          ...invokerPolicy(d),
          version: 3,
          bindings: [
            invokerPolicy(d).bindings[0],
            { ...invokerPolicy(d).bindings[1], condition: { title: "t", expression: "true" } },
          ],
        }),
      ],
      [
        "an empty condition",
        (d) => ({ ...invokerPolicy(d), bindings: [{ ...invokerPolicy(d).bindings[0], condition: {} }, invokerPolicy(d).bindings[1]] }),
      ],
      [
        "a duplicated role binding",
        (d) => ({
          ...invokerPolicy(d),
          bindings: [
            { role: user, members: [member(d, "api")] },
            { role: user, members: [member(d, "worker")] },
            invokerPolicy(d).bindings[1],
          ],
        }),
      ],
      [
        "a duplicated member",
        (d) => ({
          ...invokerPolicy(d),
          bindings: [
            { role: user, members: [member(d, "api"), member(d, "worker"), member(d, "api")] },
            invokerPolicy(d).bindings[1],
          ],
        }),
      ],
      [
        "an empty members list",
        (d) => ({ ...invokerPolicy(d), bindings: [...invokerPolicy(d).bindings, { role: "roles/viewer", members: [] }] }),
      ],
      [
        "an unexpected binding key",
        (d) => ({ ...invokerPolicy(d), bindings: [{ ...invokerPolicy(d).bindings[0], note: "x" }, invokerPolicy(d).bindings[1]] }),
      ],
      ["an unexpected policy key", (d) => ({ ...invokerPolicy(d), auditConfigs: [] })],
      ["an unknown version", (d) => ({ ...invokerPolicy(d), version: 2 })],
      ["null bindings", (d) => ({ ...invokerPolicy(d), bindings: null })],
      ["non-list bindings", (d) => ({ ...invokerPolicy(d), bindings: "all" })],
      ["a non-object binding", (d) => ({ ...invokerPolicy(d), bindings: [...invokerPolicy(d).bindings, "x"] })],
      [
        "a non-string member",
        (d) => ({ ...invokerPolicy(d), bindings: [invokerPolicy(d).bindings[0], { role: creator, members: [tasksAgent, 7] }] }),
      ],
      ["a missing etag", (d) => { const { etag, ...rest } = invokerPolicy(d); return rest; }],
      ["an empty etag", (d) => ({ ...invokerPolicy(d), etag: "" })],
      ["a non-string etag", (d) => ({ ...invokerPolicy(d), etag: 7 })],
      ["an unpadded etag", (d) => ({ ...invokerPolicy(d), etag: "BwU" })],
      ["a noncanonical etag", (d) => ({ ...invokerPolicy(d), etag: "Bx==" })],
      ["a URL-safe etag", (d) => ({ ...invokerPolicy(d), etag: "_-8=" })],
      ["an etag with whitespace", (d) => ({ ...invokerPolicy(d), etag: " BwU=" })],
      ["an oversized etag", (d) => ({ ...invokerPolicy(d), etag: "A".repeat(260) })],
      ["an array policy", () => []],
    ];
    for (const [name, policyFor] of cases) {
      test(name, async () => {
        const { world, desired } = deployed();
        world.policies.set(emailOf(desired, "tasks-invoker"), policyFor(desired));
        assert.equal(await read(world, desired), undefined);
      });
    }
  });

  describe("requires an empty direct policy on every other account", () => {
    for (const account of accounts.filter((account) => account !== "tasks-invoker")) {
      test(`${account} with a binding`, async () => {
        const { world, desired } = deployed();
        world.policies.set(emailOf(desired, account), {
          etag: etags[account],
          bindings: [{ role: "roles/iam.serviceAccountUser", members: [member(desired, "api")] }],
        });
        assert.equal(await read(world, desired), undefined);
      });
      test(`${account} with the invoker's policy`, async () => {
        const { world, desired } = deployed();
        world.policies.set(emailOf(desired, account), invokerPolicy(desired));
        assert.equal(await read(world, desired), undefined);
      });
      test(`${account} without an etag`, async () => {
        const { world, desired } = deployed();
        world.policies.set(emailOf(desired, account), {});
        assert.equal(await read(world, desired), undefined);
      });
      test(`${account} missing`, async () => {
        const { world, desired } = deployed();
        world.policies.delete(emailOf(desired, account));
        assert.equal(await read(world, desired), undefined);
      });
    }
    test("a frontend grant already present", async () => {
      const { world, desired } = deployed();
      world.policies.set(emailOf(desired, "frontend-invoker"), {
        etag: etags["frontend-invoker"],
        bindings: [
          {
            role: "roles/iam.workloadIdentityUser",
            members: [
              "principal://iam.googleapis.com/projects/759037106024/locations/global/workloadIdentityPools/workspace-vercel-deployments/subject/dpl_synthetic",
            ],
          },
        ],
      });
      assert.equal(await read(world, desired), undefined);
    });
  });

  describe("same-head siblings", () => {
    test("each PR reads and checks only its own accounts", async () => {
      const world = sandbox();
      const own = desiredFor(101);
      const sibling = desiredFor(102);
      assert.equal(own.version.head_sha, sibling.version.head_sha);
      world.deploy(own);
      world.deploy(sibling);
      assert.deepEqual(await read(world, own), etags);
      const ownEmails = new Set(accounts.map((account) => encodeURIComponent(emailOf(own, account))));
      for (const { url } of world.calls) {
        const email = url.slice(iamPrefix.length).split(":getIamPolicy")[0];
        assert.ok(ownEmails.has(email), url);
      }
      // The sibling's invoker drifts; the own PR is unaffected and the sibling is not.
      world.policies.set(emailOf(sibling, "tasks-invoker"), invokerPolicy(own));
      assert.deepEqual(await read(world, own), etags);
      assert.equal(await read(world, sibling), undefined);
    });

    test("a sibling's deployment does not stand in for a missing own account", async () => {
      const world = sandbox();
      world.deploy(desiredFor(102));
      assert.equal(await read(world, desiredFor(101)), undefined);
    });
  });

  describe("provider errors", () => {
    const failing = [
      ["a bare 404", async () => new Response(null, { status: 404 })],
      ["a proxy 404", async () => Response.json({ error: { code: 404 } }, { status: 404 })],
      ["a 403", async () => Response.json({ error: { code: 403, status: "PERMISSION_DENIED" } }, { status: 403 })],
      ["a 500", async () => new Response("oops", { status: 500 })],
      ["a redirect", async () => new Response(null, { status: 302, headers: { Location: "https://example.test/" } })],
      ["malformed JSON", async () => new Response("{", { status: 200 })],
      ["a non-object body", async () => Response.json("BwU=")],
      ["an oversized body", async () => new Response("x".repeat(2 * 1024 * 1024), { status: 200 })],
      ["a network failure", async () => { throw new TypeError("fetch failed"); }],
      ["a non-Response", async () => ({ status: 200, json: async () => ({ etag: "BwU=" }) })],
    ];
    for (const [name, respond] of failing) {
      test(`${name} for one account`, async () => {
        const { world, desired } = deployed();
        const target = encodeURIComponent(emailOf(desired, "scheduler-invoker"));
        const request = (input, init) => (String(input).includes(target) ? respond() : world.request(input, init));
        assert.equal(await read(world, desired, { request }), undefined);
      });
    }
  });

  describe("refuses input before any request", () => {
    const { world, desired } = deployed();
    const foreign = structuredClone(desired);
    foreign.resources.service_accounts.api = "workspace-preview-api-runtime@deskohub-workspace-sandbox.iam.gserviceaccount.com";
    const cases = [
      ["no options", undefined],
      ["a non-object", "options"],
      ["a noncanonical desired environment", { desired: foreign, accessToken, request: world.request }],
      ["a missing desired environment", { accessToken, request: world.request, desired: undefined }],
      ["a missing request", { desired, accessToken }],
      ["an undefined request", { desired, accessToken, request: undefined }],
      ["a non-function request", { desired, accessToken, request: "fetch" }],
      ["an invalid token", { desired, accessToken: "bad token", request: world.request }],
      ["an empty token", { desired, accessToken: "", request: world.request }],
      ["an extra option", { desired, accessToken, request: world.request, now: () => 0 }],
    ];
    for (const [name, options] of cases) {
      test(name, async () => {
        const calls = world.calls.length;
        assert.equal(await readFoundationAccountPolicies(options), undefined);
        assert.equal(world.calls.length, calls);
      });
    }
  });
});
