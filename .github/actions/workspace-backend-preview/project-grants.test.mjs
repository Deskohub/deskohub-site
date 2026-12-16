import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { observeProjectGrants, observeProjectQueueEnqueuers, observeSandboxQueueEnqueuers } from "./project-grants.mjs";

// A synthetic sandbox. Every value is a stub; nothing here reaches Google.
const repositoryId = 1015951989;
const accessToken = "stub-access-token";
const project = "deskohub-workspace-sandbox";
const projectNumber = "759037106024";
const endpoint = `https://cloudresourcemanager.googleapis.com/v3/projects/${projectNumber}:getIamPolicy`;

const desiredFor = (pr) =>
  desiredPreviewEnvironment({
    repository_id: repositoryId,
    pr_number: pr,
    head_sha: "a".repeat(40),
    head_ref: `feat/pr-${pr}`,
  });

const pr = desiredFor(1);
const later = desiredFor(12);
const prefix = pr.resources.secret_prefix;
const accountsOf = (desired) =>
  Object.values(desired.resources.service_accounts).map((email) => `serviceAccount:${email}`);

const unrelated = [
  { role: "roles/owner", members: ["user:owner@example.com", "group:admins@example.com"] },
  {
    role: "roles/run.admin",
    members: [`serviceAccount:workspace-deployer@${project}.iam.gserviceaccount.com`],
  },
  {
    role: "roles/editor",
    members: [`serviceAccount:${projectNumber}-compute@developer.gserviceaccount.com`],
  },
];

const policyWith = (bindings, extra = {}) => ({ version: 3, etag: "BwYz1A==", bindings, ...extra });

/**
 * A sandbox that serves one policy to the exact read-only request and refuses
 * any other URL, method, body, header or redirect mode.
 */
const sandbox = (respond) => {
  const calls = [];
  const request = async (input, init = {}) => {
    calls.push({ input, init });
    if (
      input !== endpoint ||
      init.method !== "POST" ||
      init.redirect !== "error" ||
      !(init.signal instanceof AbortSignal) ||
      init.headers?.Authorization !== `Bearer ${accessToken}` ||
      init.headers?.["Content-Type"] !== "application/json" ||
      init.body !== JSON.stringify({ options: { requestedPolicyVersion: 3 } })
    ) {
      return Response.json({ error: { code: 400 } }, { status: 400 });
    }
    return typeof respond === "function" ? respond() : Response.json(respond);
  };
  return { calls, request };
};

const observe = (desired, world, extra = {}) =>
  observeProjectGrants({ desired, accessToken, request: world.request, ...extra });

describe("observeProjectGrants", () => {
  test("reads only the fixed project policy, once, read-only", async () => {
    const world = sandbox(policyWith(unrelated));
    assert.equal(await observe(pr, world), "absent");
    assert.equal(world.calls.length, 1);
    assert.doesNotMatch(world.calls[0].input, /setIamPolicy|testIamPermissions|\?/);
  });

  test("treats an empty or unversioned policy as absent", async () => {
    assert.equal(await observe(pr, sandbox({ etag: "ACAB" })), "absent");
    assert.equal(await observe(pr, sandbox({ version: 1, etag: "ACAB", bindings: unrelated })), "absent");
  });

  test("finds every form of the PR's account in any binding", async () => {
    const [api] = Object.values(pr.resources.service_accounts);
    const forms = {
      canonical: accountsOf(pr)[0],
      "same-prefix extra": `serviceAccount:${prefix}extra@${project}.iam.gserviceaccount.com`,
      deleted: `deleted:serviceAccount:${api}?uid=123456789012345678901`,
      principal: `principal://iam.googleapis.com/projects/-/serviceAccounts/${api}`,
      "deleted principal": `deleted:principal://iam.googleapis.com/projects/${project}/serviceAccounts/${api}?uid=1`,
      "mixed case": `serviceAccount:${api.toUpperCase()}`,
    };
    for (const [label, member] of Object.entries(forms)) {
      const world = sandbox(policyWith([...unrelated, { role: "roles/secretmanager.secretAccessor", members: [member] }]));
      assert.equal(await observe(pr, world), "present", label);
    }
  });

  test("counts conditional and custom-role grants", async () => {
    const world = sandbox(
      policyWith([
        ...unrelated,
        {
          role: `projects/${project}/roles/previewRuntime`,
          members: accountsOf(pr).slice(0, 1),
          condition: { title: "expires", expression: 'request.time < timestamp("2027-01-01T00:00:00Z")' },
        },
      ])
    );
    assert.equal(await observe(pr, world), "present");
  });

  test("keeps sibling PRs apart across the delimiter", async () => {
    const world = sandbox(
      policyWith([
        ...unrelated,
        { role: "roles/run.invoker", members: [...accountsOf(later), ...accountsOf(desiredFor(10))] },
      ])
    );
    assert.equal(await observe(pr, world), "absent");
    assert.equal(await observe(later, world), "present");
  });

  test("answers concurrent PRs independently from one transport", async () => {
    let inFlight = 0;
    let peak = 0;
    const policy = policyWith([...unrelated, { role: "roles/run.invoker", members: accountsOf(later) }]);
    const world = sandbox(async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      return Response.json(policy);
    });
    const desired = [pr, later, desiredFor(2), later, pr];
    const results = await Promise.all(desired.map((each) => observe(each, world)));
    assert.deepEqual(results, ["absent", "present", "absent", "present", "absent"]);
    assert.equal(world.calls.length, desired.length);
    assert.ok(peak > 1);
  });

  test("doubts a malformed policy even after a match", async () => {
    const own = { role: "roles/run.invoker", members: accountsOf(pr) };
    const cases = {
      "not an object": [own],
      "unknown policy key": { ...policyWith([own]), kind: "x" },
      "missing etag": { version: 3, bindings: [own] },
      "unknown version": policyWith([own], { version: 2 }),
      "bindings not a list": policyWith({ own }),
      "null bindings": { version: 3, etag: "ACAB", bindings: null },
      "null version": { version: null, etag: "ACAB", bindings: [own] },
      "unknown binding key": policyWith([own, { ...unrelated[0], extra: true }]),
      "role malformed": policyWith([own, { role: "owner", members: ["user:a@example.com"] }]),
      "empty members": policyWith([own, { role: "roles/viewer", members: [] }]),
      "non-string member": policyWith([own, { role: "roles/viewer", members: [7] }]),
      "member with whitespace": policyWith([own, { role: "roles/viewer", members: ["user:a @example.com"] }]),
      "deleted without uid": policyWith([own, { role: "roles/viewer", members: ["deleted:user:a@example.com"] }]),
      "malformed account email": policyWith([own, { role: "roles/viewer", members: ["serviceAccount:not-an-email"] }]),
      "condition without expression": policyWith([own, { ...unrelated[0], condition: { title: "t" } }]),
      "condition below version 3": policyWith([{ ...unrelated[0], condition: { expression: "true" } }], { version: 1 }),
      "audit configs not a list": policyWith([own], { auditConfigs: {} }),
    };
    for (const [label, body] of Object.entries(cases)) {
      assert.equal(await observe(pr, sandbox(body)), "unknown", label);
    }
  });

  test("doubts a prefix it cannot place", async () => {
    const members = [
      `principalSet://iam.googleapis.com/projects/${projectNumber}/locations/global/workloadIdentityPools/${prefix}pool/*`,
      `serviceAccount:${prefix}api@other-project.iam.gserviceaccount.com`,
    ];
    for (const member of members) {
      const world = sandbox(policyWith([...unrelated, { role: "roles/viewer", members: [member] }]));
      assert.equal(await observe(pr, world), "unknown", member);
    }
  });

  test("doubts a failing or oversized read", async () => {
    // Well formed, so only its size can make it unreadable.
    const big = policyWith(Array.from({ length: 20_000 }, () => unrelated[1]));
    assert.ok(JSON.stringify(big).length > 1024 * 1024);
    const responses = {
      "permission denied": () => Response.json({ error: { code: 403 } }, { status: 403 }),
      "server error": () => Response.json({}, { status: 500 }),
      "not json": () => new Response("<html>", { status: 200 }),
      redirect: () => Response.redirect("https://example.invalid/", 302),
      "not a response": () => ({ status: 200, json: async () => policyWith([]) }),
      oversized: () => Response.json(big),
      "transport throws": () => {
        throw new Error("network");
      },
    };
    for (const [label, respond] of Object.entries(responses)) {
      assert.equal(await observe(pr, sandbox(respond)), "unknown", label);
    }
  });

  test("refuses a non-canonical desired environment, credential or transport", async () => {
    const world = sandbox(policyWith(unrelated));
    const tampered = structuredClone(pr);
    tampered.resources.secret_prefix = "wp-";
    assert.equal(await observe(tampered, world), "unknown");
    assert.equal(await observe(undefined, world), "unknown");
    assert.equal(await observe(pr, world, { request: undefined }), "unknown");
    assert.equal(await observe(pr, world, { accessToken: "bad token\n" }), "unknown");
    assert.equal(await observeProjectGrants(), "unknown");
    assert.equal(world.calls.length, 0);
  });

  test("never returns identifiers or provider text", async () => {
    const world = sandbox(() =>
      Response.json({ error: { code: 500, message: prefix } }, { status: 500 })
    );
    assert.equal(await observe(pr, world), "unknown");
  });
});

const enqueuers = (desired, world, extra = {}) =>
  observeProjectQueueEnqueuers({ desired, accessToken, request: world.request, ...extra });

describe("observeProjectQueueEnqueuers", () => {
  const enqueuer = "roles/cloudtasks.enqueuer";
  const own = { role: enqueuer, members: accountsOf(pr).slice(0, 1) };

  test("the operator can check enqueue scope before any PR exists", async () => {
    for (const [bindings, expected] of [[unrelated, "absent"], [[own], "present"], [[{}], "unknown"]]) {
      const world = sandbox(policyWith(bindings));
      const options = { accessToken, request: world.request };
      assert.equal(await observeSandboxQueueEnqueuers(options), expected);
      assert.equal(await observeProjectQueueEnqueuers(options), "unknown");
      assert.equal(await observeProjectGrants(options), "unknown");
      assert.equal(world.calls.length, 1);
    }
    assert.equal(await observeSandboxQueueEnqueuers(null), "unknown");
    assert.equal(await observeSandboxQueueEnqueuers({ get request() { throw new Error(); } }), "unknown");
  });

  test("reads only the fixed project policy, once, read-only", async () => {
    const world = sandbox(policyWith(unrelated));
    assert.equal(await enqueuers(pr, world), "absent");
    assert.equal(world.calls.length, 1);
    assert.doesNotMatch(world.calls[0].input, /setIamPolicy|testIamPermissions|\?/);
  });

  test("treats an empty or unversioned policy without the role as absent", async () => {
    assert.equal(await enqueuers(pr, sandbox({ etag: "ACAB" })), "absent");
    assert.equal(await enqueuers(pr, sandbox({ version: 1, etag: "ACAB", bindings: unrelated })), "absent");
  });

  test("finds the exact role held by any member", async () => {
    const [api] = Object.values(later.resources.service_accounts);
    const members = {
      "this PR": accountsOf(pr)[0],
      "other PR": accountsOf(later)[0],
      "shared account": `serviceAccount:workspace-deployer@${project}.iam.gserviceaccount.com`,
      "deleted member": `deleted:serviceAccount:${api}?uid=123456789012345678901`,
      "unrelated user": "user:someone@example.com",
      "foreign account": `serviceAccount:${projectNumber}-compute@developer.gserviceaccount.com`,
      "principal set": `principalSet://iam.googleapis.com/projects/${projectNumber}/locations/global/workloadIdentityPools/pool/*`,
    };
    for (const [label, member] of Object.entries(members)) {
      const world = sandbox(policyWith([...unrelated, { role: enqueuer, members: [member] }]));
      assert.equal(await enqueuers(pr, world), "present", label);
    }
  });

  test("counts a conditional binding, including one scoped to a queue", async () => {
    const world = sandbox(
      policyWith([
        ...unrelated,
        {
          ...own,
          condition: {
            title: "one queue",
            expression: 'resource.name.startsWith("projects/p/locations/l/queues/q")',
          },
        },
      ])
    );
    assert.equal(await enqueuers(pr, world), "present");
  });

  test("matches only the exact predefined role", async () => {
    const lookalikes = [
      "roles/cloudtasks.enqueuerAdmin",
      "roles/cloudtasks.admin",
      "roles/cloudtasks.queueAdmin",
      "roles/CloudTasks.Enqueuer",
      `projects/${project}/roles/cloudtasks.enqueuer`,
      "organizations/123/roles/cloudtasks.enqueuer",
    ];
    for (const role of lookalikes) {
      const world = sandbox(policyWith([...unrelated, { role, members: accountsOf(pr) }]));
      assert.equal(await enqueuers(pr, world), "absent", role);
    }
  });

  test("answers the same for simultaneous sibling environments", async () => {
    let inFlight = 0;
    let peak = 0;
    const respondWith = (bindings) =>
      sandbox(async () => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight--;
        return Response.json(policyWith(bindings));
      });
    const held = respondWith([...unrelated, { role: enqueuer, members: accountsOf(later) }]);
    const clear = respondWith(unrelated);
    const desired = [pr, later, desiredFor(2), desiredFor(10)];
    const results = await Promise.all([
      ...desired.map((each) => enqueuers(each, held)),
      ...desired.map((each) => enqueuers(each, clear)),
      // The PR-grant reader shares the transport and keeps its own answer.
      observe(pr, held),
      observe(later, held),
    ]);
    assert.deepEqual(results, [
      ...desired.map(() => "present"),
      ...desired.map(() => "absent"),
      "absent",
      "present",
    ]);
    assert.equal(held.calls.length + clear.calls.length, desired.length * 2 + 2);
    assert.ok(peak > 1);
  });

  test("doubts a malformed policy even after a match", async () => {
    const cases = {
      "not an object": [own],
      "unknown policy key": { ...policyWith([own]), kind: "x" },
      "missing etag": { version: 3, bindings: [own] },
      "unknown version": policyWith([own], { version: 2 }),
      "bindings not a list": policyWith({ own }),
      "unknown binding key": policyWith([own, { ...unrelated[0], extra: true }]),
      "role malformed": policyWith([own, { role: "owner", members: ["user:a@example.com"] }]),
      "empty members": policyWith([own, { role: "roles/viewer", members: [] }]),
      "non-string member": policyWith([own, { role: "roles/viewer", members: [7] }]),
      "member with whitespace": policyWith([own, { role: "roles/viewer", members: ["user:a @example.com"] }]),
      "deleted without uid": policyWith([own, { role: "roles/viewer", members: ["deleted:user:a@example.com"] }]),
      "malformed account email": policyWith([own, { role: "roles/viewer", members: ["serviceAccount:not-an-email"] }]),
      "malformed member in the match": policyWith([{ role: enqueuer, members: ["user:a@example.com", null] }]),
      "condition without expression": policyWith([own, { ...unrelated[0], condition: { title: "t" } }]),
      "condition below version 3": policyWith([{ ...own, condition: { expression: "true" } }], { version: 1 }),
      "audit configs not a list": policyWith([own], { auditConfigs: {} }),
    };
    for (const [label, body] of Object.entries(cases)) {
      assert.equal(await enqueuers(pr, sandbox(body)), "unknown", label);
    }
  });

  test("doubts a failing or oversized read", async () => {
    const big = policyWith([own, ...Array.from({ length: 20_000 }, () => unrelated[1])]);
    assert.ok(JSON.stringify(big).length > 1024 * 1024);
    const responses = {
      "permission denied": () => Response.json({ error: { code: 403 } }, { status: 403 }),
      "server error": () => Response.json({}, { status: 500 }),
      "not json": () => new Response("<html>", { status: 200 }),
      redirect: () => Response.redirect("https://example.invalid/", 302),
      "not a response": () => ({ status: 200, json: async () => policyWith([own]) }),
      oversized: () => Response.json(big),
      "transport throws": () => {
        throw new Error("network");
      },
    };
    for (const [label, respond] of Object.entries(responses)) {
      assert.equal(await enqueuers(pr, sandbox(respond)), "unknown", label);
    }
  });

  test("refuses a non-canonical desired environment, credential or transport", async () => {
    const world = sandbox(policyWith([own]));
    const tampered = structuredClone(pr);
    tampered.resources.project = "other-project";
    assert.equal(await enqueuers(tampered, world), "unknown");
    assert.equal(await enqueuers(undefined, world), "unknown");
    assert.equal(await enqueuers(pr, world, { request: undefined }), "unknown");
    assert.equal(await enqueuers(pr, world, { accessToken: "bad token\n" }), "unknown");
    assert.equal(await observeProjectQueueEnqueuers(), "unknown");
    assert.equal(world.calls.length, 0);
  });
});

test("an unreadable project scope cannot establish either kind of absence", async () => {
  for (const observe of [observeProjectGrants, observeProjectQueueEnqueuers]) {
    assert.equal(await observe(null), "unknown");
    assert.equal(await observe({ get desired() { throw new Error("unreadable"); } }), "unknown");
  }
});
