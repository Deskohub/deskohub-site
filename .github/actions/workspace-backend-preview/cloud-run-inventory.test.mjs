import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  desiredPreviewEnvironment,
  previewEnvironmentImageRepository,
  previewEnvironmentLabels,
  previewEnvironmentSecretId,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { planPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment-plan.mjs";
import { observePreviewServices } from "./cloud-run-inventory.mjs";

// A synthetic Cloud Run. Every value is a stub; nothing here reaches Google.
const repositoryId = 1015951989;
const accessToken = "stub-access-token";
const parent = "projects/deskohub-workspace-sandbox/locations/europe-west1";
const roles = ["api", "tasks-worker", "scheduler-worker"];
const sha = (char) => char.repeat(40);
const digest = (char) => `sha256:${char.repeat(64)}`;

const desiredFor = (pr, headSha, headRef = `feat/pr-${pr}`) =>
  desiredPreviewEnvironment({
    repository_id: repositoryId,
    pr_number: pr,
    head_sha: headSha,
    head_ref: headRef,
  });

const serviceName = (desired, role) =>
  `${parent}/services/${desired.resources.services[role]}`;

/** What a PR's stack deploys for one role at one head. */
const deployed = (desired, role, overrides = {}) => {
  const headSha = desired.version.head_sha;
  const id = desired.resources.services[role];
  const name = serviceName(desired, role);
  const tag = desired.version.revision_tag;
  const revision = `${id}-${tag}`;
  const labels = {
    ...desired.resources.labels,
    [previewEnvironmentLabels.commit]: headSha,
    "unrelated-label": "https://example.invalid/leak",
  };
  const origin = desired.resources.service_origins[role];
  const accounts = desired.resources.service_accounts;
  const service = {
    name,
    uri: origin,
    urls: [origin],
    labels,
    generation: "3",
    observedGeneration: "3",
    reconciling: false,
    invokerIamDisabled: false,
    terminalCondition: { type: "Ready", state: "CONDITION_SUCCEEDED" },
    latestReadyRevision: `${name}/revisions/${revision}`,
    latestCreatedRevision: `${name}/revisions/${revision}`,
    trafficStatuses: [
      {
        type: "TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION",
        revision,
        percent: 100,
        tag,
        uri: origin.replace("https://", `https://${tag}---`),
      },
    ],
  };
  const revisionBody = {
    name: `${name}/revisions/${revision}`,
    service: id,
    labels: { ...labels },
    generation: "1",
    observedGeneration: "1",
    reconciling: false,
    conditions: [
      { type: "Ready", state: "CONDITION_SUCCEEDED" },
      { type: "ContainerHealthy", state: "CONDITION_SUCCEEDED" },
    ],
    serviceAccount: role === "api" ? accounts.api : accounts.worker,
    containers: [
      {
        image: `${previewEnvironmentImageRepository}@${overrides.digest ?? digest("d")}`,
        env: [
          { name: "WORKSPACE_SERVICE_ROLE", value: role },
          { name: "WORKSPACE_DEPLOYMENT_STAGE", value: "preview" },
          { name: "WORKSPACE_PREVIEW_COMMIT_SHA", value: headSha },
          {
            name: "WORKSPACE_PREVIEW_DEPLOYMENT_ID",
            value: overrides.deployment ?? `dpl_pr${desired.resources.pr_number}`,
          },
          {
            name: "WORKSPACE_PREVIEW_BRANCH_TAG",
            value: desired.branch.backend_branch_tag,
          },
          {
            name: "WORKSPACE_PREVIEW_NEON_BRANCH_ID",
            value: `br-pr-${desired.resources.pr_number}`,
          },
          {
            name: "DATABASE_URL",
            valueSource: {
              secretKeyRef: {
                secret: previewEnvironmentSecretId(desired.environment_id, "database"),
                version: "4",
              },
            },
          },
          {
            name: "BETTER_AUTH_SECRETS",
            valueSource: {
              secretKeyRef: {
                secret: `projects/deskohub-workspace-sandbox/secrets/${previewEnvironmentSecretId(desired.environment_id, "signing")}`,
                version: "2",
              },
            },
          },
        ],
      },
    ],
  };
  const bindings = [
    {
      role: "roles/run.invoker",
      members:
        role === "tasks-worker"
          ? [`serviceAccount:${accounts["tasks-invoker"]}`]
          : role === "scheduler-worker"
            ? [`serviceAccount:${accounts["scheduler-invoker"]}`]
            : [
                "serviceAccount:workspace-preview-frontend@deskohub-workspace-sandbox.iam.gserviceaccount.com",
              ],
    },
  ];
  return { service, revision: revisionBody, policy: { version: 1, bindings } };
};

/** A sandbox holding resources by full name, with a request log. */
const sandbox = () => {
  const resources = new Map();
  const calls = [];
  const put = (desired, role, overrides) => {
    const { service, revision, policy } = deployed(desired, role, overrides);
    resources.set(service.name, service);
    resources.set(revision.name, revision);
    resources.set(`${service.name}:getIamPolicy`, policy);
    return { service, revision, policy };
  };
  const putAll = (desired, overrides) =>
    Object.fromEntries(roles.map((role) => [role, put(desired, role, overrides)]));
  const request = async (input, options = {}) => {
    calls.push({ url: String(input), options });
    const url = new URL(input);
    const key = decodeURIComponent(url.pathname.replace(/^\/v2\//, ""));
    const query = key.endsWith(":getIamPolicy") ? "?options.requestedPolicyVersion=3" : "";
    if (url.origin !== "https://run.googleapis.com" || url.search !== query) {
      return Response.json({ error: { code: 400 } }, { status: 400 });
    }
    if (!resources.has(key)) {
      return Response.json(
        { error: { code: 404, status: "NOT_FOUND", message: `${key} at ${accessToken}` } },
        { status: 404 }
      );
    }
    return Response.json(structuredClone(resources.get(key)));
  };
  return { resources, calls, put, putAll, request };
};

const observe = (world, desired, extra = {}) =>
  observePreviewServices({ desired, accessToken, request: world.request, ...extra });

const allUnknown = (reason) =>
  Object.fromEntries(roles.map((role) => [role, { state: "unknown", reason }]));

describe("observePreviewServices", () => {
  test("reports each role ready at the head with its actual bindings", async () => {
    const world = sandbox();
    const desired = desiredFor(17, sha("a"));
    world.putAll(desired);
    const observed = await observe(world, desired);
    assert.deepEqual(Object.keys(observed), roles);
    for (const role of roles) {
      assert.deepEqual(observed[role], {
        state: "present",
        value: {
          name: desired.resources.services[role],
          ready: true,
          labels: {
            ...desired.resources.labels,
            [previewEnvironmentLabels.commit]: sha("a"),
          },
          commit_sha: sha("a"),
          image_digest: digest("d"),
          deployment_id: "dpl_pr17",
          database_branch_id: "br-pr-17",
          branch_tag: desired.branch.backend_branch_tag,
        },
      });
    }
  });

  test("sends only GETs that refuse redirects to the exact sandbox resources", async () => {
    const world = sandbox();
    const desired = desiredFor(17, sha("a"));
    world.putAll(desired);
    await observe(world, desired);
    const expected = roles.flatMap((role) => {
      const name = serviceName(desired, role);
      return [
        name,
        `${name}/revisions/${desired.resources.services[role]}-${desired.version.revision_tag}`,
        `${name}:getIamPolicy?options.requestedPolicyVersion=3`,
      ].map((path) => `https://run.googleapis.com/v2/${path}`);
    });
    assert.deepEqual(world.calls.map(({ url }) => url).sort(), expected.sort());
    for (const { options } of world.calls) {
      assert.equal(options.method, "GET");
      assert.equal(options.redirect, "error");
      assert.equal(options.body, undefined);
      assert.equal(options.headers.Authorization, `Bearer ${accessToken}`);
    }
  });

  test("never carries origins, provider messages, extra labels or the token", async () => {
    const world = sandbox();
    const desired = desiredFor(17, sha("a"));
    world.putAll(desired);
    world.resources.delete(serviceName(desired, "api"));
    const text = JSON.stringify(await observe(world, desired));
    for (const leak of ["https://", "run.app", "unrelated-label", accessToken, "NOT_FOUND"]) {
      assert.ok(!text.includes(leak), leak);
    }
  });

  test("reports absence only when Cloud Run affirms NOT_FOUND", async () => {
    const world = sandbox();
    const desired = desiredFor(17, sha("a"));
    assert.deepEqual(await observe(world, desired), {
      api: { state: "absent" },
      "tasks-worker": { state: "absent" },
      "scheduler-worker": { state: "absent" },
    });
    const bare404 = async () => new Response("not here", { status: 404 });
    assert.deepEqual(
      await observe(world, desired, { request: bare404 }),
      allUnknown("cloud-run-unreadable")
    );
    const proxy404 = async () =>
      Response.json({ error: { code: 404, status: "UNAVAILABLE" } }, { status: 404 });
    assert.deepEqual(
      await observe(world, desired, { request: proxy404 }),
      allUnknown("cloud-run-unreadable")
    );
  });

  test("fails closed with a fixed reason when Cloud Run is unreadable", async () => {
    const desired = desiredFor(17, sha("a"));
    const secretMessage = `postgres://user:${accessToken}@ep-x.neon.tech/db`;
    const failures = [
      async () => Response.json({ error: { message: secretMessage } }, { status: 403 }),
      async () => Response.json({ error: { message: secretMessage } }, { status: 500 }),
      async () => new Response("<html>", { status: 200 }),
      async () => new Response(null, { status: 302, headers: { Location: "https://evil.invalid" } }),
      async () => {
        throw new TypeError(`redirect refused for ${secretMessage}`);
      },
    ];
    for (const request of failures) {
      const observed = await observe({ request }, desired);
      assert.deepEqual(observed, allUnknown("cloud-run-unreadable"));
    }
  });

  test("reports an unreadable revision or invoker policy as unknown", async () => {
    const world = sandbox();
    const desired = desiredFor(17, sha("a"));
    const { revision } = world.put(desired, "api");
    world.put(desired, "tasks-worker");
    world.resources.delete(revision.name);
    world.resources.delete(`${serviceName(desired, "tasks-worker")}:getIamPolicy`);
    const observed = await observe(world, desired);
    assert.deepEqual(observed.api, { state: "unknown", reason: "service-not-serving" });
    assert.deepEqual(observed["tasks-worker"], { state: "unknown", reason: "iam-unreadable" });
  });

  test("refuses a desired environment that is not canonical for this sandbox", async () => {
    const world = sandbox();
    const desired = desiredFor(17, sha("a"));
    const tampered = [
      undefined,
      {},
      { ...desired, resources: { ...desired.resources, services: { ...desired.resources.services, api: "workspace-api-pilot" } } },
      { ...desired, resources: { ...desired.resources, project: "deskohub-workspace-production" } },
      { ...desired, resources: { ...desired.resources, image_repository: "europe-west1-docker.pkg.dev/deskohub-workspace-sandbox/workspace-backend-preview/backend" } },
      { ...desired, version: { ...desired.version, revision_tag: "c-0000000000000000" } },
      desiredPreviewEnvironment({ repository_id: 42, pr_number: 17, head_sha: sha("a"), head_ref: "feat/pr-17" }),
    ];
    for (const value of tampered) {
      assert.deepEqual(await observe(world, value), allUnknown("desired-invalid"));
    }
    assert.equal(world.calls.length, 0);
  });

  test("refuses a missing or malformed access token without a request", async () => {
    const world = sandbox();
    const desired = desiredFor(17, sha("a"));
    for (const token of [undefined, "", "a b", "line\nbreak", 7]) {
      assert.deepEqual(
        await observe(world, desired, { accessToken: token }),
        allUnknown("credentials-invalid")
      );
    }
    assert.equal(world.calls.length, 0);
  });

  describe("stale state is present but not ready", () => {
    const cases = {
      "service reconciling": ({ service }) => {
        service.reconciling = true;
      },
      "generation not observed": ({ service }) => {
        service.observedGeneration = "2";
      },
      "terminal condition failed": ({ service }) => {
        service.terminalCondition.state = "CONDITION_FAILED";
      },
      "a newer revision is pending": ({ service }) => {
        service.latestCreatedRevision = `${service.name}/revisions/next`;
      },
      "the serving revision is not the latest ready": ({ service }) => {
        service.latestReadyRevision = `${service.name}/revisions/other`;
      },
      "revision not ready": ({ revision }) => {
        revision.conditions = [{ type: "Ready", state: "CONDITION_RECONCILING" }];
      },
      "revision reconciling": ({ revision }) => {
        revision.reconciling = true;
      },
      "commit tag missing": ({ service }) => {
        delete service.trafficStatuses[0].tag;
      },
      "tag at another origin": ({ service }) => {
        service.trafficStatuses[0].uri = "https://c-0---elsewhere.a.run.app";
      },
      "worker invoker missing": ({ policy }) => {
        policy.bindings = [];
      },
      "worker invoker conditional": ({ policy }) => {
        policy.bindings[0].condition = { expression: "true" };
      },
    };
    for (const [name, mutate] of Object.entries(cases)) {
      test(name, async () => {
        const world = sandbox();
        const desired = desiredFor(17, sha("a"));
        mutate(world.put(desired, "tasks-worker"));
        const observed = await observe(world, desired);
        assert.equal(observed["tasks-worker"].state, "present");
        assert.equal(observed["tasks-worker"].value.ready, false);
      });
    }

    test("reports the commit a stale service actually runs", async () => {
      const world = sandbox();
      world.putAll(desiredFor(17, sha("a")));
      const observed = await observe(world, desiredFor(17, sha("b")));
      for (const role of roles) {
        assert.equal(observed[role].state, "present");
        assert.equal(observed[role].value.ready, true);
        assert.equal(observed[role].value.commit_sha, sha("a"));
      }
    });
  });

  describe("drift fails closed with a fixed reason", () => {
    const env = (revision, name) =>
      revision.containers[0].env.find((item) => item.name === name);
    const cases = {
      "service-foreign": {
        "service owned by another PR": ({ service }) => {
          service.labels[previewEnvironmentLabels.pr] = "18";
        },
        "service without ownership labels": ({ service }) => {
          service.labels = {};
        },
        "revision owned by another environment": ({ revision }) => {
          revision.labels[previewEnvironmentLabels.environment] = "wp-000000-17";
        },
      },
      "service-foreign-invoker": {
        "missing tag with another PR's invoker": ({ service, policy }) => {
          delete service.trafficStatuses[0].tag;
          policy.bindings[0].members.push(
            "serviceAccount:wp-a272a6-18-tasks-inv@deskohub-workspace-sandbox.iam.gserviceaccount.com"
          );
        },
        "another PR's account with a different role": ({ policy }) => {
          policy.bindings.push({
            role: "roles/run.admin",
            members: ["serviceAccount:wp-a272a6-18-tasks-inv@deskohub-workspace-sandbox.iam.gserviceaccount.com"],
          });
        },
        "another PR's invoker": ({ policy }) => {
          policy.bindings[0].members.push(
            "serviceAccount:wp-a272a6-18-tasks-inv@deskohub-workspace-sandbox.iam.gserviceaccount.com"
          );
        },
        "a user invoker": ({ policy }) => {
          policy.bindings[0].members.push("user:someone@example.invalid");
        },
      },
      "service-public": {
        "reconciling with public access": ({ service, policy }) => {
          service.reconciling = true;
          policy.bindings[0].members.push("allUsers");
        },
        "allUsers invoker": ({ policy }) => {
          policy.bindings[0].members.push("allUsers");
        },
        "allAuthenticatedUsers viewer": ({ policy }) => {
          policy.bindings.push({ role: "roles/run.viewer", members: ["allAuthenticatedUsers"] });
        },
        "invoker check disabled": ({ service }) => {
          service.invokerIamDisabled = true;
        },
      },
      "service-ambiguous": {
        "duplicate tag on another revision": ({ service }) => {
          service.trafficStatuses.push({
            ...service.trafficStatuses[0], percent: 0, revision: "other",
          });
        },
        "non-numeric traffic percentage": ({ service }) => {
          service.trafficStatuses[0].percent = "100";
        },
        "traffic split across revisions": ({ service }) => {
          service.trafficStatuses[0].percent = 50;
          service.trafficStatuses.push({
            type: "TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION",
            revision: "other",
            percent: 50,
          });
        },
        "traffic to latest": ({ service }) => {
          service.trafficStatuses[0].type = "TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST";
        },
        "two containers": ({ revision }) => {
          revision.containers.push(structuredClone(revision.containers[0]));
        },
      },
      "service-not-serving": {
        "deleting service": ({ service }) => {
          service.deleteTime = "2026-01-01T00:00:00Z";
        },
        "deleting revision": ({ revision }) => {
          revision.deleteTime = "2026-01-01T00:00:00Z";
        },
        "no traffic": ({ service }) => {
          service.trafficStatuses = [];
        },
      },
      "service-conflicting": {
        "service answers under another name": ({ service }) => {
          service.name = `${parent}/services/workspace-api-pilot`;
        },
        "service at another origin": ({ service }) => {
          service.uri = "https://workspace-api-pilot-759037106024.europe-west1.run.app";
          service.urls = [service.uri];
        },
        "unexpected revision suffix": ({ service }) => {
          service.trafficStatuses[0].revision += "-extra";
        },
        "revision outside the commit naming": ({ service }) => {
          service.trafficStatuses[0].revision = "wp-a272a6-17-tasks-00001-abc";
        },
        "commit label disagrees with the binding": ({ revision }) => {
          revision.labels[previewEnvironmentLabels.commit] = sha("c");
        },
        "binding disagrees with the revision name": ({ revision }) => {
          env(revision, "WORKSPACE_PREVIEW_COMMIT_SHA").value = sha("c");
        },
        "role binding for another role": ({ revision }) => {
          env(revision, "WORKSPACE_SERVICE_ROLE").value = "api";
        },
        "revision of another service": ({ revision }) => {
          revision.service = "workspace-tasks-preview";
        },
      },
      "service-unscoped": {
        "image in the pilot repository": ({ revision }) => {
          revision.containers[0].image = `europe-west1-docker.pkg.dev/deskohub-workspace-sandbox/workspace-backend-preview/backend@${digest("d")}`;
        },
        "image by mutable tag": ({ revision }) => {
          revision.containers[0].image = `${previewEnvironmentImageRepository}:latest`;
        },
        "shared runtime account": ({ revision }) => {
          revision.serviceAccount = "workspace-preview-worker@deskohub-workspace-sandbox.iam.gserviceaccount.com";
        },
        "pilot database secret": ({ revision }) => {
          env(revision, "DATABASE_URL").valueSource.secretKeyRef.secret = "workspace-backend-preview-database";
        },
        "another PR's secret": ({ revision }) => {
          env(revision, "BETTER_AUTH_SECRETS").valueSource.secretKeyRef.secret = "wp-a272a6-18-signing";
        },
        "unpinned secret version": ({ revision }) => {
          env(revision, "BETTER_AUTH_SECRETS").valueSource.secretKeyRef.version = "latest";
        },
        "secret volume of another owner": ({ revision }) => {
          revision.volumes = [{ name: "v", secret: { secret: "workspace-nightly-signing", items: [{ version: "1", path: "s" }] } }];
        },
      },
      "service-malformed": {
        "duplicate binding": ({ revision }) => {
          revision.containers[0].env.push({ name: "WORKSPACE_PREVIEW_DEPLOYMENT_ID", value: "dpl_other" });
        },
        "missing deployment binding": ({ revision }) => {
          revision.containers[0].env = revision.containers[0].env.filter(
            (item) => item.name !== "WORKSPACE_PREVIEW_DEPLOYMENT_ID"
          );
        },
        "deployment binding from a secret": ({ revision }) => {
          const item = env(revision, "WORKSPACE_PREVIEW_DEPLOYMENT_ID");
          delete item.value;
          item.valueSource = { secretKeyRef: { secret: "wp-a272a6-17-deployment", version: "1" } };
        },
        "malformed deployment ID": ({ revision }) => {
          env(revision, "WORKSPACE_PREVIEW_DEPLOYMENT_ID").value = "https://evil.invalid";
        },
        "non-string deployment binding": ({ revision }) => {
          env(revision, "WORKSPACE_PREVIEW_DEPLOYMENT_ID").value = ["dpl_fake"];
        },
        "malformed Neon branch": ({ revision }) => {
          env(revision, "WORKSPACE_PREVIEW_NEON_BRANCH_ID").value = "preview/feat";
        },
        "value and source together": ({ revision }) => {
          env(revision, "DATABASE_URL").value = "postgres://leak";
        },
      },
    };
    for (const [reason, group] of Object.entries(cases)) {
      for (const [name, mutate] of Object.entries(group)) {
        test(`${reason}: ${name}`, async () => {
          const world = sandbox();
          const desired = desiredFor(17, sha("a"));
          world.putAll(desired);
          const target = {
            service: world.resources.get(serviceName(desired, "tasks-worker")),
            revision: world.resources.get(
              `${serviceName(desired, "tasks-worker")}/revisions/${desired.resources.services["tasks-worker"]}-${desired.version.revision_tag}`
            ),
            policy: world.resources.get(`${serviceName(desired, "tasks-worker")}:getIamPolicy`),
          };
          mutate(target);
          const observed = await observe(world, desired);
          assert.deepEqual(observed["tasks-worker"], { state: "unknown", reason });
          // One role's drift never taints another's evidence.
          assert.equal(observed.api.state, "present");
          assert.equal(observed["scheduler-worker"].state, "present");
        });
      }
    }
  });

  describe("concurrent PRs", () => {
    test("each PR sees only its own services", async () => {
      const world = sandbox();
      const first = desiredFor(17, sha("a"));
      const second = desiredFor(18, sha("a"), "feat/other");
      world.putAll(first);
      assert.deepEqual(await observe(world, second), {
        api: { state: "absent" },
        "tasks-worker": { state: "absent" },
        "scheduler-worker": { state: "absent" },
      });
      world.putAll(second, { digest: digest("e"), deployment: "dpl_second" });
      const [a, b] = await Promise.all([observe(world, first), observe(world, second)]);
      for (const role of roles) {
        assert.equal(a[role].value.image_digest, digest("d"));
        assert.equal(b[role].value.image_digest, digest("e"));
        assert.equal(a[role].value.deployment_id, "dpl_pr17");
        assert.equal(b[role].value.deployment_id, "dpl_second");
        assert.equal(a[role].value.labels[previewEnvironmentLabels.pr], "17");
        assert.equal(b[role].value.labels[previewEnvironmentLabels.pr], "18");
      }
      for (const { url } of world.calls) {
        assert.match(url, /\/services\/wp-[0-9a-f]{6}-1[78]-(api|tasks|scheduler)\b/);
      }
    });

    test("an update to one PR leaves the other's evidence unchanged", async () => {
      const world = sandbox();
      const first = desiredFor(17, sha("a"));
      const second = desiredFor(18, sha("b"));
      world.putAll(first);
      world.putAll(second);
      const before = await observe(world, second);
      const moved = desiredFor(17, sha("c"));
      world.putAll(moved, { digest: digest("f") });
      assert.deepEqual(await observe(world, second), before);
      const updated = await observe(world, moved);
      for (const role of roles) {
        assert.equal(updated[role].value.commit_sha, sha("c"));
        assert.equal(updated[role].value.ready, true);
      }
    });

    test("a service another PR's stack wrote under this PR's name is foreign", async () => {
      const world = sandbox();
      const own = desiredFor(17, sha("a"));
      const other = desiredFor(18, sha("a"));
      const { service, revision } = deployed(other, "api");
      service.name = serviceName(own, "api");
      world.resources.set(service.name, service);
      world.resources.set(revision.name, revision);
      const observed = await observe(world, own);
      assert.deepEqual(observed.api, { state: "unknown", reason: "service-foreign" });
    });
  });

  test("satisfies the planner's service contract for reuse and stale heads", async () => {
    const world = sandbox();
    const desired = desiredFor(17, sha("a"));
    world.putAll(desired);
    const request = {
      repository_id: repositoryId,
      pr_number: 17,
      head_sha: sha("a"),
      head_ref: "feat/pr-17",
    };
    const inventory = {
      observe: async (wanted) => ({
        frontend: {
          state: "present",
          value: { deployment_id: "dpl_pr17", git_ref: "feat/pr-17", commit_sha: sha("a"), ready: true },
        },
        database: {
          state: "present",
          value: { branch_id: "br-pr-17", branch_name: "preview/feat/pr-17", integration_owned: true },
        },
        image: {
          state: "present",
          value: {
            tag: wanted.version.image_tag,
            digest: digest("d"),
            labels: { ...wanted.resources.labels, [previewEnvironmentLabels.commit]: wanted.version.head_sha },
          },
        },
        builds: { state: "present", value: { generation: "123", in_flight: [] } },
        queues: Object.fromEntries(
          Object.entries(wanted.resources.queues).map(([topic, name]) => [
            topic,
            {
              state: "present",
              value: {
                name,
                environment_id: wanted.environment_id,
                owned: true,
                target_safe: true,
                grants_safe: true,
                running: true,
                pending: false,
              },
            },
          ])
        ),
        services: await observePreviewServices({ desired: wanted, accessToken, request: world.request }),
      }),
    };
    const reuse = await planPreviewEnvironment({
      requested: request,
      live: { ok: true, request },
      inventory,
    });
    assert.equal(reuse.action, "reuse");

    world.resources
      .get(`${serviceName(desired, "api")}:getIamPolicy`)
      .bindings[0].members.push("allUsers");
    const refused = await planPreviewEnvironment({
      requested: request,
      live: { ok: true, request },
      inventory,
    });
    assert.equal(refused.action, "refuse");
    assert.deepEqual(refused.unknown, [{ component: "api", reason: "service-public" }]);
  });
});
