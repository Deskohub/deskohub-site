import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  desiredPreviewEnvironment,
  previewDeploymentSecret,
  previewEnvironmentLabels,
  previewEnvironmentSecretId,
  previewImageRegistry,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { planPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment-plan.mjs";
import { sha256Hex } from "../../../packages/workspace-cloud-run/src/sha256.mjs";
import {
  checkServiceRevision, observeDrainedService, observePreviewServices, observeRetiringServices,
} from "./cloud-run-inventory.mjs";

import {
  accessToken, callbackOriginDigest, deployed, desiredFor, digest, parent, repositoryId, roles, runtimeBindingName, sandbox, serviceCreateTime,
  serviceName, serviceUid, sha,
} from "./cloud-run.test-utils.mjs";

const observe = (world, desired, extra = {}) =>
  observePreviewServices({ desired, accessToken, request: world.request, ...extra });

const applicationSettingsVariable = "WORKSPACE_PREVIEW_APPLICATION_SETTINGS";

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
          service_uid: serviceUid(desired, role),
          service_generation: "3",
          service_create_time: serviceCreateTime(desired, role),
          commit_sha: sha("a"),
          image_digest: digest("d"),
          deployment_id: "dpl_pr17",
          database_branch_id: "br-pr-17",
          branch_tag: desired.branch.backend_branch_tag,
          database_version: "4",
          database_endpoint: "b".repeat(64),
          ...(role === "tasks-worker"
            ? { callback_origin_digest: sha256Hex("https://workspace-pr17-aaaaaa.vercel.app") }
            : {}),
        },
      });
    }
  });

  test("reports each service's own identity exactly as Cloud Run returns it", async () => {
    const world = sandbox();
    const first = desiredFor(17, sha("a"));
    const second = desiredFor(18, sha("a"), "feat/other");
    world.putAll(first);
    world.putAll(second);
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    const time = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
    const uids = new Set();
    const times = new Set();
    for (const desired of [first, second]) {
      const observed = await observe(world, desired);
      for (const role of roles) {
        const { value } = observed[role];
        const { service } = deployed(desired, role);
        assert.equal(value.service_uid, service.uid);
        assert.equal(value.service_generation, service.generation);
        assert.equal(value.service_create_time, service.createTime);
        assert.match(value.service_uid, uuid);
        assert.match(value.service_create_time, time);
        uids.add(value.service_uid);
        times.add(value.service_create_time);
      }
    }
    assert.equal(uids.size, roles.length * 2);
    assert.equal(times.size, roles.length * 2);
  });

  test("passes service identity through uncoerced and leaves readiness to the revision", async () => {
    const desired = desiredFor(17, sha("a"));
    const cases = [
      { label: "missing", patch: { uid: undefined, createTime: undefined } },
      { label: "numeric generation", patch: { generation: 3, observedGeneration: 3 } },
      { label: "uppercase uid", patch: { uid: serviceUid(desired, "api").toUpperCase() } },
      { label: "offset time", patch: { createTime: "2026-11-18T09:11:42+01:00" } },
      { label: "wrong types", patch: { uid: 42, createTime: { seconds: 1 } } },
    ];
    for (const { label, patch } of cases) {
      const world = sandbox();
      world.putAll(desired);
      const { service } = world.put(desired, "api");
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) delete service[key];
        else service[key] = value;
      }
      const observed = await observe(world, desired);
      assert.equal(observed.api.state, "present", label);
      assert.equal(observed.api.value.ready, true, label);
      assert.deepEqual(observed.api.value.service_uid, service.uid, label);
      assert.deepEqual(observed.api.value.service_generation, service.generation, label);
      assert.deepEqual(observed.api.value.service_create_time, service.createTime, label);
    }
  });

  test("a missing service generation still blocks readiness", async () => {
    const world = sandbox();
    const desired = desiredFor(17, sha("a"));
    world.putAll(desired);
    const { service } = world.put(desired, "api");
    delete service.generation;
    const observed = await observe(world, desired);
    assert.equal(observed.api.state, "present");
    assert.equal(observed.api.value.ready, false);
    assert.equal(observed.api.value.service_generation, undefined);
  });

  test("identity never stands in for the checks that refuse a service", async () => {
    const world = sandbox();
    const desired = desiredFor(17, sha("a"));
    world.putAll(desired);
    world.put(desired, "api").service.invokerIamDisabled = true;
    world.put(desired, "tasks-worker").service.labels[previewEnvironmentLabels.pr] = "18";
    const observed = await observe(world, desired);
    assert.deepEqual(observed.api, { state: "unknown", reason: "service-public" });
    assert.deepEqual(observed["tasks-worker"], { state: "unknown", reason: "service-foreign" });
  });

  const databaseEnv = (revision) =>
    revision.containers[0].env.find(({ name }) => name === "DATABASE_URL");
  const endpointEnv = (revision) =>
    revision.containers[0].env.find(({ name }) => name === "WORKSPACE_PREVIEW_DATABASE_ENDPOINT");

  test("reports each role's own database pin and endpoint fingerprint", async () => {
    const world = sandbox();
    const desired = desiredFor(17, sha("a"));
    const pins = { api: ["1", "c"], "tasks-worker": ["9999999999", "d"], "scheduler-worker": ["120", "e"] };
    for (const role of roles) {
      const { revision } = world.put(desired, role);
      databaseEnv(revision).valueSource.secretKeyRef.version = pins[role][0];
      endpointEnv(revision).value = pins[role][1].repeat(64);
    }
    const observed = await observe(world, desired);
    for (const role of roles) {
      assert.equal(observed[role].value.ready, true);
      assert.equal(observed[role].value.database_version, pins[role][0]);
      assert.equal(observed[role].value.database_endpoint, pins[role][1].repeat(64));
    }
    const text = JSON.stringify(observed);
    for (const leak of ["DATABASE_URL", "WORKSPACE_PREVIEW_DATABASE_ENDPOINT", "secrets/", `${desired.environment_id}-database`, "postgres"]) {
      assert.ok(!text.includes(leak), leak);
    }
  });

  for (const role of roles) {
    test(role + " refuses a database pin that is not a canonical version string", async () => {
      const desired = desiredFor(17, sha("a"));
      for (const version of [4, 4.0, 1e3, null, undefined, "", "0", "04", "+4", " 4", "4 ", "4.0", "1e3", "latest", "12345678901", ["4"], { value: "4" }]) {
        const world = sandbox();
        world.putAll(desired);
        const { revision } = world.put(desired, role);
        databaseEnv(revision).valueSource.secretKeyRef.version = version;
        const observed = await observe(world, desired);
        assert.deepEqual(observed[role], { state: "unknown", reason: "service-unscoped" }, String(version));
        // The refusal stays with the drifted role.
        for (const other of roles.filter((name) => name !== role)) {
          assert.equal(observed[other].value.database_version, "4");
        }
      }
    });
  }

  test("reports the database pin only from the PR's own database secret", async () => {
    const desired = desiredFor(17, sha("a"));
    for (const secret of [
      `${desiredFor(18, sha("a")).environment_id}-database`,
      `${desired.environment_id}-settings`,
      "workspace-backend-preview-database",
    ]) {
      const world = sandbox();
      world.putAll(desired);
      databaseEnv(world.put(desired, "api").revision).valueSource.secretKeyRef.secret = secret;
      assert.deepEqual((await observe(world, desired)).api, { state: "unknown", reason: "service-unscoped" });
    }
  });

  test("another secret's version never stands in for the database pin", async () => {
    const world = sandbox();
    const desired = desiredFor(17, sha("a"));
    world.putAll(desired);
    const { revision } = world.put(desired, "api");
    revision.containers[0].env = revision.containers[0].env.filter(({ name }) => name !== "DATABASE_URL");
    assert.deepEqual((await observe(world, desired)).api, { state: "unknown", reason: "service-unscoped" });
  });

  test("keeps each PR's database pin and endpoint separate", async () => {
    const world = sandbox();
    const first = desiredFor(17, sha("a"));
    const second = desiredFor(18, sha("a"), "feat/other");
    world.putAll(first);
    world.putAll(second);
    for (const role of roles) {
      const { revision } = world.put(second, role);
      databaseEnv(revision).valueSource.secretKeyRef.version = "7";
      endpointEnv(revision).value = "f".repeat(64);
    }
    const [a, b] = await Promise.all([observe(world, first), observe(world, second)]);
    for (const role of roles) {
      assert.equal(a[role].value.database_version, "4");
      assert.equal(a[role].value.database_endpoint, "b".repeat(64));
      assert.equal(b[role].value.database_version, "7");
      assert.equal(b[role].value.database_endpoint, "f".repeat(64));
    }
  });

  test("accepts the PR database in either sandbox project spelling", async () => {
    const desired = desiredFor(17, sha("a"));
    for (const project of ["deskohub-workspace-sandbox", "759037106024"]) {
      const world = sandbox();
      const { revision } = world.put(desired, "api");
      const database = revision.containers[0].env.find(({ name }) => name === "DATABASE_URL");
      database.valueSource.secretKeyRef.secret = `projects/${project}/secrets/${desired.environment_id}-database`;
      assert.equal((await observe(world, desired)).api.value.ready, true);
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
      { ...desired, resources: { ...desired.resources, image_repository: "europe-west1-docker.pkg.dev/deskohub-workspace-sandbox/workspace-preview-environments/backend" } },
      { ...desired, resources: { ...desired.resources, image_repository: previewImageRegistry("wp-a272a6-18").image } },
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
      // A stale worker reports the callback origin its own head bound.
      assert.equal(
        observed["tasks-worker"].value.callback_origin_digest,
        sha256Hex("https://workspace-pr17-aaaaaa.vercel.app")
      );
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
        "another PR's tagged worker": ({ revision }) => {
          const other = desiredFor(18, sha("a"));
          env(revision, "WORKSPACE_PREVIEW_WORKER_ORIGIN").value =
            other.resources.service_origins["tasks-worker"].replace("https://", `https://${other.version.revision_tag}---`);
        },
        "another head's worker": ({ revision }) => {
          const entry = env(revision, "WORKSPACE_PREVIEW_WORKER_ORIGIN");
          entry.value = entry.value.replace("a".repeat(16), "b".repeat(16));
        },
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
        "image in the retired shared repository": ({ revision }) => {
          revision.containers[0].image = `europe-west1-docker.pkg.dev/deskohub-workspace-sandbox/workspace-preview-environments/backend@${digest("d")}`;
        },
        "image in a sibling PR's repository": ({ revision }) => {
          revision.containers[0].image = `${previewImageRegistry("wp-a272a6-171").image}@${digest("d")}`;
        },
        "image in a prefix PR's repository": ({ revision }) => {
          revision.containers[0].image = `${previewImageRegistry("wp-a272a6-1").image}@${digest("d")}`;
        },
        "another package of the PR's repository": ({ revision }) => {
          revision.containers[0].image = `${previewImageRegistry("wp-a272a6-17").registryUri}/other@${digest("d")}`;
        },
        "image by mutable tag": ({ revision }) => {
          revision.containers[0].image = `${previewImageRegistry("wp-a272a6-17").image}:latest`;
        },
        "image under the project number": ({ revision }) => {
          revision.containers[0].image = `${previewImageRegistry("wp-a272a6-17").image.replace("deskohub-workspace-sandbox", "759037106024")}@${digest("d")}`;
        },
        "shared runtime account": ({ revision }) => {
          revision.serviceAccount = "workspace-preview-worker@deskohub-workspace-sandbox.iam.gserviceaccount.com";
        },
        "database in another project": ({ revision }) => {
          env(revision, "DATABASE_URL").valueSource.secretKeyRef.secret = "projects/759037106025/secrets/wp-a272a6-17-database";
        },
        "pilot database secret": ({ revision }) => {
          env(revision, "DATABASE_URL").valueSource.secretKeyRef.secret = "workspace-backend-preview-database";
        },
        "another PR's secret": ({ revision }) => {
          env(revision, applicationSettingsVariable).valueSource.secretKeyRef.secret = "wp-a272a6-18-settings";
        },
        "unpinned secret version": ({ revision }) => {
          env(revision, applicationSettingsVariable).valueSource.secretKeyRef.version = "latest";
        },
        "secret volume of another owner": ({ revision }) => {
          revision.volumes = [{ name: "v", secret: { secret: "workspace-nightly-signing", items: [{ version: "1", path: "s" }] } }];
        },
      },
      "service-malformed": {
        "invalid database endpoint fingerprint": ({ revision }) => {
          env(revision, "WORKSPACE_PREVIEW_DATABASE_ENDPOINT").value = "not-a-fingerprint";
        },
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

  for (const role of roles) {
    test(role + " needs its own unconditional invocation grant", async () => {
      const desired = desiredFor(17, sha("a"));
      const world = sandbox();
      const { policy } = world.put(desired, role);
      const [binding] = policy.bindings;
      for (const bindings of [[], [{ ...binding, condition: { expression: "true" } }]]) {
        policy.bindings = bindings;
        const service = (await observe(world, desired))[role];
        assert.equal(service.state, "present");
        assert.equal(service.value.ready, false);
      }
      for (const bindings of [null, [{ ...binding, members: [] }]]) {
        policy.bindings = bindings;
        assert.deepEqual((await observe(world, desired))[role], {
          state: "unknown", reason: "iam-unreadable",
        });
      }
    });

    test(role + " refuses additional invokers even alongside the correct grant", async () => {
      const desired = desiredFor(17, sha("a"));
      const other = desiredFor(18, sha("a"));
      const world = sandbox();
      const { policy } = world.put(desired, role);
      const [binding] = policy.bindings;
      for (const email of [
        "workspace-frontend-preview@deskohub-workspace-sandbox.iam.gserviceaccount.com",
        other.resources.service_accounts["frontend-invoker"],
        desired.resources.service_accounts.api,
        desired.resources.service_accounts[role === "api" ? "tasks-invoker" : "frontend-invoker"],
      ]) {
        policy.bindings = [binding, { role: "roles/run.invoker", members: ["serviceAccount:" + email] }];
        assert.deepEqual((await observe(world, desired))[role], {
          state: "unknown", reason: "service-foreign-invoker",
        });
      }
    });
  }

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

describe("closed API inventory", () => {
  test("a healthy API that has lost its only grant stays unready to ordinary callers", async () => {
    const world = sandbox();
    const desired = desiredFor(17, sha("b"));
    world.putAll(desired);
    const { policy } = world.put(desired, "api");
    const options = { desired, accessToken, request: world.request };
    const before = await observeRetiringServices(options);
    assert.equal(before.api.value.closed, false);
    assert.equal(before.api.value.ready, true);
    for (const bindings of [undefined, []]) {
      policy.bindings = bindings;
      const verified = await observeRetiringServices(options);
      assert.equal(verified.api.value.closed, true);
      assert.equal(verified.api.value.ready, false);
      for (const role of ["tasks-worker", "scheduler-worker"]) {
        assert.equal(verified[role].value.ready, true);
        assert.equal(Object.hasOwn(verified[role].value, "closed"), false);
      }
      const ordinary = await observePreviewServices({ ...options, closed: true }, true);
      assert.equal(ordinary.api.value.ready, false);
      assert.equal(Object.hasOwn(ordinary.api.value, "closed"), false);
    }
    const noTransport = await observeRetiringServices({ desired, accessToken });
    assert.equal(noTransport.api.state, "unknown");
  });
  test("losing a route or keeping any direct binding cannot prove a healthy closed API", async () => {
    for (const change of [
      ({ service }) => { service.reconciling = true; },
      ({ revision }) => { revision.reconciling = true; },
      ({ service }) => { for (const status of service.trafficStatuses) delete status.tag; },
      ({ policy }) => { policy.bindings = [{ role: "roles/run.viewer", members: ["user:someone@example.invalid"] }]; },
    ]) {
      const world = sandbox();
      const desired = desiredFor(17, sha("b"));
      world.putAll(desired);
      const live = world.put(desired, "api");
      live.policy.bindings = [];
      change(live);
      const observed = await observeRetiringServices({ desired, accessToken, request: world.request });
      assert.notEqual(observed.api.value?.closed, true);
    }
  });
});

describe("tasks-worker callback origin digest", () => {
  const digestName = "WORKSPACE_PREVIEW_CALLBACK_ORIGIN_SHA256";
  const pilotName = "WORKSPACE_CACHE_INVALIDATION_FRONTEND_ORIGIN";
  const envOf = (revision) => revision.containers[0].env;
  const withoutDigest = (revision) => {
    revision.containers[0].env = envOf(revision).filter(({ name }) => name !== digestName);
  };
  const ownSecret = (desired) => ({
    secretKeyRef: {
      secret: `projects/deskohub-workspace-sandbox/secrets/${desired.resources.secret_prefix}callback`,
      version: "1",
    },
  });
  const otherRoles = roles.filter((role) => role !== "tasks-worker");

  test("only the tasks-worker reports the digest its own head bound, in every mode", async () => {
    const world = sandbox();
    const desired = desiredFor(4321, sha("c"));
    world.putAll(desired);
    const expected = sha256Hex(`https://workspace-pr4321-cccccc.vercel.app`);
    assert.equal(callbackOriginDigest(desired), expected);
    const options = { desired, accessToken, request: world.request };
    for (const observed of [await observePreviewServices(options), await observeRetiringServices(options)]) {
      assert.equal(observed["tasks-worker"].state, "present");
      assert.equal(observed["tasks-worker"].value.callback_origin_digest, expected);
      for (const role of otherRoles) {
        assert.equal(observed[role].state, "present");
        assert.equal(Object.hasOwn(observed[role].value, "callback_origin_digest"), false, role);
      }
    }
    for (const role of roles) {
      const drained = await observeDrainedService({ ...options, role });
      assert.equal(
        drained.value.callback_origin_digest,
        role === "tasks-worker" ? expected : undefined,
        role
      );
      assert.equal(Object.hasOwn(drained.value, "callback_origin_digest"), role === "tasks-worker", role);
    }
  });

  test("checkServiceRevision binds the digest only for the tasks-worker", () => {
    const desired = desiredFor(17, sha("a"));
    for (const role of roles) {
      const { revision } = deployed(desired, role);
      const revisionId = revision.name.split("/").at(-1);
      const { bindings } = checkServiceRevision(revision, { role, desired, revisionId });
      if (role === "tasks-worker") {
        assert.equal(bindings.callbackOriginDigest, callbackOriginDigest(desired));
      } else {
        assert.equal(Object.hasOwn(bindings, "callbackOriginDigest"), false, role);
      }
    }
  });

  test("a superseded worker keeps its own head's digest beside the current head's", async () => {
    const world = sandbox();
    const stale = desiredFor(17, sha("a"));
    const current = desiredFor(17, sha("b"));
    world.putAll(stale);
    const before = await observe(world, current);
    assert.equal(before["tasks-worker"].value.commit_sha, sha("a"));
    assert.equal(before["tasks-worker"].value.callback_origin_digest, callbackOriginDigest(stale));
    world.putAll(current);
    const after = await observe(world, current);
    assert.equal(after["tasks-worker"].value.commit_sha, sha("b"));
    assert.equal(after["tasks-worker"].value.callback_origin_digest, callbackOriginDigest(current));
    assert.notEqual(callbackOriginDigest(stale), callbackOriginDigest(current));
    // A superseded revision is checked by its own head, and still needs it.
    const { revision } = deployed(stale, "tasks-worker");
    const revisionId = revision.name.split("/").at(-1);
    assert.equal(
      checkServiceRevision(revision, { role: "tasks-worker", desired: current, revisionId }).bindings
        .callbackOriginDigest,
      callbackOriginDigest(stale)
    );
    withoutDigest(revision);
    assert.throws(
      () => checkServiceRevision(revision, { role: "tasks-worker", desired: current, revisionId }),
      { reason: "service-malformed" }
    );
  });

  test("reports a changed well-formed value as is, for the controller to compare", async () => {
    const world = sandbox();
    const desired = desiredFor(17, sha("a"));
    const changed = sha256Hex("https://workspace-pr17-other.vercel.app");
    world.putAll(desired, { callbackOriginDigest: changed });
    const callsBefore = world.calls.length;
    const observed = await observe(world, desired);
    assert.equal(observed["tasks-worker"].state, "present");
    assert.equal(observed["tasks-worker"].value.ready, true);
    assert.equal(observed["tasks-worker"].value.callback_origin_digest, changed);
    assert.notEqual(changed, callbackOriginDigest(desired));
    // The digest never chooses what is read.
    const reference = sandbox();
    reference.putAll(desired);
    await observe(reference, desired);
    assert.deepEqual(
      world.calls.slice(callsBefore).map(({ url }) => url).sort(),
      reference.calls.map(({ url }) => url).sort()
    );
  });

  test("never carries the frontend origin", async () => {
    const world = sandbox();
    const desired = desiredFor(17, sha("a"));
    world.putAll(desired);
    const text = JSON.stringify(await observe(world, desired));
    for (const leak of ["vercel.app", "workspace-pr17", "https://"]) {
      assert.ok(!text.includes(leak), leak);
    }
  });

  describe("a tasks-worker without exactly one plain lowercase digest is malformed", () => {
    const valid = (desired) => callbackOriginDigest(desired);
    const setDigest = (revision, entry) => {
      const env = envOf(revision);
      env[env.findIndex(({ name }) => name === digestName)] = entry;
    };
    const cases = {
      missing: (revision) => withoutDigest(revision),
      empty: (revision) => setDigest(revision, { name: digestName, value: "" }),
      "omitted value": (revision) => setDigest(revision, { name: digestName }),
      uppercase: (revision, desired) =>
        setDigest(revision, { name: digestName, value: valid(desired).toUpperCase() }),
      short: (revision, desired) => setDigest(revision, { name: digestName, value: valid(desired).slice(1) }),
      long: (revision, desired) => setDigest(revision, { name: digestName, value: `${valid(desired)}0` }),
      prefixed: (revision, desired) =>
        setDigest(revision, { name: digestName, value: `sha256:${valid(desired)}` }),
      padded: (revision, desired) => setDigest(revision, { name: digestName, value: ` ${valid(desired)}` }),
      "raw origin": (revision) =>
        setDigest(revision, { name: digestName, value: "https://workspace-pr17-aaaaaa.vercel.app" }),
      number: (revision) => setDigest(revision, { name: digestName, value: 1 }),
      array: (revision, desired) => setDigest(revision, { name: digestName, value: [valid(desired)] }),
      duplicate: (revision, desired) => envOf(revision).push({ name: digestName, value: valid(desired) }),
      "own secret": (revision, desired) =>
        setDigest(revision, { name: digestName, valueSource: ownSecret(desired) }),
    };
    for (const [label, mutate] of Object.entries(cases)) {
      test(label, async () => {
        const world = sandbox();
        const desired = desiredFor(17, sha("a"));
        world.putAll(desired);
        mutate(world.put(desired, "tasks-worker").revision, desired);
        const observed = await observe(world, desired);
        assert.deepEqual(observed["tasks-worker"], { state: "unknown", reason: "service-malformed" });
        for (const role of otherRoles) assert.equal(observed[role].state, "present", role);
      });
    }

    test("inherited", () => {
      const desired = desiredFor(17, sha("a"));
      const { revision } = deployed(desired, "tasks-worker");
      const revisionId = revision.name.split("/").at(-1);
      setDigest(revision, Object.assign(Object.create({ value: valid(desired) }), { name: digestName }));
      assert.throws(
        () => checkServiceRevision(revision, { role: "tasks-worker", desired, revisionId }),
        { reason: "service-malformed" }
      );
    });
  });

  describe("other roles carry no digest in any form", () => {
    for (const role of otherRoles) {
      for (const [label, entry] of Object.entries({
        plain: (desired) => ({ name: digestName, value: callbackOriginDigest(desired) }),
        empty: () => ({ name: digestName, value: "" }),
        secret: (desired) => ({ name: digestName, valueSource: ownSecret(desired) }),
      })) {
        test(`${role} ${label}`, async () => {
          const world = sandbox();
          const desired = desiredFor(17, sha("a"));
          world.putAll(desired);
          envOf(world.put(desired, role).revision).push(entry(desired));
          const observed = await observe(world, desired);
          assert.deepEqual(observed[role], { state: "unknown", reason: "service-conflicting" });
        });
      }
    }
  });

  describe("no role carries the pilot's frontend origin in any form", () => {
    for (const role of roles) {
      for (const [label, entry] of Object.entries({
        plain: () => ({ name: pilotName, value: "https://workspace-pr17-aaaaaa.vercel.app" }),
        empty: () => ({ name: pilotName, value: "" }),
        omitted: () => ({ name: pilotName }),
        secret: (desired) => ({ name: pilotName, valueSource: ownSecret(desired) }),
        "foreign secret": () => ({
          name: pilotName,
          valueSource: { secretKeyRef: { secret: "shared-frontend-origin", version: "1" } },
        }),
      })) {
        test(`${role} ${label}`, async () => {
          const world = sandbox();
          const desired = desiredFor(17, sha("a"));
          world.putAll(desired);
          envOf(world.put(desired, role).revision).push(entry(desired));
          const observed = await observe(world, desired);
          assert.deepEqual(observed[role], { state: "unknown", reason: "service-conflicting" });
          assert.ok(!JSON.stringify(observed).includes("vercel.app"));
        });
      }
    }
  });
});

describe("per-deployment runtime binding", () => {
  const envOf = (revision) => revision.containers[0].env;
  const bindingOf = (revision) => envOf(revision).find(({ name }) => name === runtimeBindingName);
  const setBinding = (revision, entry) => {
    const env = envOf(revision);
    env[env.findIndex(({ name }) => name === runtimeBindingName)] = entry;
  };
  const withoutBinding = (revision) => {
    revision.containers[0].env = envOf(revision).filter(({ name }) => name !== runtimeBindingName);
  };
  const runtimeSecretId = (desired, deployment) => previewDeploymentSecret(desired.environment_id, deployment).secretId;
  const pinned = (secret, version = "1") => ({ name: runtimeBindingName, valueSource: { secretKeyRef: { secret, version } } });
  const revisionIdOf = (revision) => revision.name.split("/").at(-1);
  const check = (revision, role, desired) =>
    checkServiceRevision(revision, { role, desired, revisionId: revisionIdOf(revision) });

  test("every role's fixture pins its own deployment's runtime secret at version 1", () => {
    const desired = desiredFor(17, sha("a"));
    for (const role of roles) {
      const { revision } = deployed(desired, role, { deployment: "dpl_Own17" });
      assert.deepEqual(bindingOf(revision).valueSource.secretKeyRef, {
        secret: runtimeSecretId(desired, "dpl_Own17"),
        version: "1",
      });
      assert.equal(check(revision, role, desired).bindings.deployment, "dpl_Own17");
    }
  });

  test("a fixture with a malformed deployment ID still sets up and is refused as malformed", async () => {
    const world = sandbox();
    const desired = desiredFor(17, sha("a"));
    world.putAll(desired);
    world.put(desired, "api", { deployment: "https://evil.invalid" });
    const observed = await observe(world, desired);
    assert.deepEqual(observed.api, { state: "unknown", reason: "service-malformed" });
    assert.equal(observed["tasks-worker"].value.ready, true);
  });

  test("serving revisions are ready with the binding and report it nowhere", async () => {
    const world = sandbox();
    const desired = desiredFor(17, sha("a"));
    world.putAll(desired);
    const observed = await observe(world, desired);
    for (const role of roles) {
      assert.equal(observed[role].value.ready, true, role);
      assert.equal(observed[role].value.deployment_id, "dpl_pr17", role);
    }
    const text = JSON.stringify(observed);
    for (const leak of [runtimeBindingName, "runtime-", runtimeSecretId(desired, "dpl_pr17")]) {
      assert.ok(!text.includes(leak), leak);
    }
    // The pin is checked by name; its payload is never read.
    assert.ok(world.calls.every(({ url }) => url.startsWith("https://run.googleapis.com/v2/projects/")));
  });

  test("accepts only the short, project ID and project number spellings", async () => {
    const desired = desiredFor(17, sha("a"));
    const id = runtimeSecretId(desired, "dpl_pr17");
    for (const secret of [
      id,
      `projects/deskohub-workspace-sandbox/secrets/${id}`,
      `projects/759037106024/secrets/${id}`,
    ]) {
      for (const role of roles) {
        const { revision } = deployed(desired, role);
        bindingOf(revision).valueSource.secretKeyRef.secret = secret;
        assert.equal(check(revision, role, desired).bindings.deployment, "dpl_pr17", secret);
      }
    }
  });

  for (const role of roles) {
    describe(`${role} refuses anything but exactly one pin of its own deployment`, () => {
      const desired = desiredFor(17, sha("a"));
      const own = runtimeSecretId(desired, "dpl_pr17");
      const cases = {
        "service-unscoped": {
          missing: (revision) => withoutBinding(revision),
          "plain value": (revision) => setBinding(revision, { name: runtimeBindingName, value: own }),
          "empty plain value": (revision) => setBinding(revision, { name: runtimeBindingName }),
          "inline binding": (revision) =>
            setBinding(revision, { name: runtimeBindingName, value: JSON.stringify({ deployment: "dpl_pr17" }) }),
          "sibling deployment": (revision) => setBinding(revision, pinned(runtimeSecretId(desired, "dpl_Sibling17"))),
          "another PR's secret for the same deployment": (revision) =>
            setBinding(revision, pinned(runtimeSecretId(desiredFor(18, sha("a")), "dpl_pr17"))),
          "a prefix PR's secret for the same deployment": (revision) =>
            setBinding(revision, pinned(runtimeSecretId(desiredFor(1, sha("a")), "dpl_pr17"))),
          "the database secret": (revision) =>
            setBinding(revision, pinned(previewEnvironmentSecretId(desired.environment_id, "database"))),
          "a foreign project number": (revision) => setBinding(revision, pinned(`projects/759037106025/secrets/${own}`)),
          "a foreign project ID": (revision) => setBinding(revision, pinned(`projects/deskohub-workspace-production/secrets/${own}`)),
          "a version resource name": (revision) => setBinding(revision, pinned(`projects/759037106024/secrets/${own}/versions/1`)),
          "a shared secret": (revision) => setBinding(revision, pinned("workspace-preview-runtime-binding")),
          latest: (revision) => setBinding(revision, pinned(own, "latest")),
          "an alias": (revision) => setBinding(revision, pinned(own, "current")),
          "version 2": (revision) => setBinding(revision, pinned(own, "2")),
          "padded version": (revision) => setBinding(revision, pinned(own, "01")),
          "spaced version": (revision) => setBinding(revision, pinned(own, " 1")),
          "numeric version": (revision) => setBinding(revision, pinned(own, 1)),
          "array version": (revision) => setBinding(revision, pinned(own, ["1"])),
          "full version name": (revision) => setBinding(revision, pinned(own, `${previewDeploymentSecret(desired.environment_id, "dpl_pr17").version}`)),
          "missing version": (revision) =>
            setBinding(revision, { name: runtimeBindingName, valueSource: { secretKeyRef: { secret: own } } }),
          "stale pin beside an otherwise current deployment": (revision) => {
            envOf(revision).find(({ name }) => name === "WORKSPACE_PREVIEW_DEPLOYMENT_ID").value = "dpl_Next17";
          },
        },
        "service-malformed": {
          duplicated: (revision) => envOf(revision).push(pinned(own)),
          "conflicting plain and secret entries": (revision) => envOf(revision).push({ name: runtimeBindingName, value: own }),
          "value beside its source": (revision) => {
            bindingOf(revision).value = own;
          },
          "source without a secret reference": (revision) => setBinding(revision, { name: runtimeBindingName, valueSource: {} }),
          "null secret reference": (revision) =>
            setBinding(revision, { name: runtimeBindingName, valueSource: { secretKeyRef: null } }),
          "array secret reference": (revision) =>
            setBinding(revision, { name: runtimeBindingName, valueSource: { secretKeyRef: [own, "1"] } }),
        },
      };
      for (const [reason, group] of Object.entries(cases)) {
        for (const [label, mutate] of Object.entries(group)) {
          test(`${reason}: ${label}`, async () => {
            const world = sandbox();
            world.putAll(desired);
            mutate(world.put(desired, role).revision);
            const observed = await observe(world, desired);
            assert.deepEqual(observed[role], { state: "unknown", reason }, label);
            for (const other of roles.filter((name) => name !== role)) {
              assert.equal(observed[other].value.ready, true, other);
            }
          });
        }
      }
    });
  }

  test("refuses inherited secret reference fields", () => {
    // Only reachable in memory: Cloud Run's JSON has no prototypes.
    const desired = desiredFor(17, sha("a"));
    for (const role of roles) {
      const { revision } = deployed(desired, role);
      const own = runtimeSecretId(desired, "dpl_pr17");
      for (const secretKeyRef of [
        Object.create({ secret: own, version: "1" }),
        Object.assign(Object.create({ version: "1" }), { secret: own }),
        Object.assign(Object.create({ secret: own }), { version: "1" }),
      ]) {
        setBinding(revision, { name: runtimeBindingName, valueSource: { secretKeyRef } });
        assert.throws(() => check(revision, role, desired), { reason: "service-malformed" }, role);
      }
    }
  });

  test("each role is checked against its own revision's deployment", async () => {
    const world = sandbox();
    const desired = desiredFor(17, sha("a"));
    const deployments = { api: "dpl_Api17", "tasks-worker": "dpl_Tasks17", "scheduler-worker": "dpl_Scheduler17" };
    for (const role of roles) world.put(desired, role, { deployment: deployments[role] });
    const observed = await observe(world, desired);
    for (const role of roles) {
      assert.equal(observed[role].value.ready, true, role);
      assert.equal(observed[role].value.deployment_id, deployments[role], role);
    }
    // Pinning a sibling role's deployment is refused.
    setBinding(world.put(desired, "api", { deployment: deployments.api }).revision, pinned(runtimeSecretId(desired, deployments["tasks-worker"])));
    assert.deepEqual((await observe(world, desired)).api, { state: "unknown", reason: "service-unscoped" });
  });

  test("retiring and drained revisions use their own deployment", async () => {
    const world = sandbox();
    const desired = desiredFor(17, sha("b"));
    world.putAll(desired, { deployment: "dpl_Retiring17" });
    const options = { desired, accessToken, request: world.request };
    const retiring = await observeRetiringServices(options);
    for (const role of roles) {
      assert.equal(retiring[role].state, "present", role);
      assert.equal(retiring[role].value.deployment_id, "dpl_Retiring17", role);
      const drained = await observeDrainedService({ ...options, role });
      assert.equal(drained.healthy, true, role);
      assert.equal(drained.value.deployment_id, "dpl_Retiring17", role);
    }
    for (const role of roles) {
      setBinding(world.put(desired, role, { deployment: "dpl_Retiring17" }).revision, pinned(runtimeSecretId(desired, "dpl_pr17")));
    }
    const refused = await observeRetiringServices(options);
    for (const role of roles) {
      assert.deepEqual(refused[role], { state: "unknown", reason: "service-unscoped" }, role);
      await assert.rejects(observeDrainedService({ ...options, role }), { reason: "service-unscoped" });
    }
  });

  test("a superseded revision keeps its own deployment's pin, never the current head's", () => {
    const stale = desiredFor(17, sha("a"));
    const current = desiredFor(17, sha("b"));
    for (const role of roles) {
      const { revision } = deployed(stale, role, { deployment: "dpl_Stale17" });
      assert.equal(check(revision, role, current).bindings.deployment, "dpl_Stale17", role);
      setBinding(revision, pinned(runtimeSecretId(current, "dpl_Current17")));
      assert.throws(() => check(revision, role, current), { reason: "service-unscoped" }, role);
      withoutBinding(revision);
      assert.throws(() => check(revision, role, current), { reason: "service-unscoped" }, role);
    }
  });

  test("returns the same bindings as before, without the pin", () => {
    const desired = desiredFor(17, sha("a"));
    const { revision } = deployed(desired, "api");
    assert.deepEqual(Object.keys(check(revision, "api", desired).bindings).sort(), [
      "branchTag", "commit", "databaseEndpoint", "databaseVersion", "deployment", "neonBranch", "role", "stage", "workerOrigin",
    ]);
  });

  test("other guards keep their refusal reasons over a broken pin", async () => {
    const cases = {
      "service-malformed": (revision) => {
        envOf(revision).find(({ name }) => name === "WORKSPACE_PREVIEW_DEPLOYMENT_ID").value = "https://evil.invalid";
      },
      "service-conflicting": (revision) => {
        envOf(revision).find(({ name }) => name === "WORKSPACE_SERVICE_ROLE").value = "api";
      },
      "service-foreign": (revision) => {
        revision.labels[previewEnvironmentLabels.environment] = "wp-000000-17";
      },
      "service-ambiguous": (revision) => {
        revision.containers.push(structuredClone(revision.containers[0]));
      },
    };
    for (const [reason, mutate] of Object.entries(cases)) {
      const world = sandbox();
      const desired = desiredFor(17, sha("a"));
      world.putAll(desired);
      const { revision } = world.put(desired, "tasks-worker");
      withoutBinding(revision);
      mutate(revision);
      assert.deepEqual((await observe(world, desired))["tasks-worker"], { state: "unknown", reason }, reason);
    }
  });
});

describe("per-PR application settings secret", () => {
  const settingsName = applicationSettingsVariable;
  const settingsRoles = ["api", "tasks-worker"];
  const envOf = (revision) => revision.containers[0].env;
  const settingsOf = (revision) => envOf(revision).find(({ name }) => name === settingsName);
  const setSettings = (revision, entry) => {
    const env = envOf(revision);
    const index = env.findIndex(({ name }) => name === settingsName);
    if (index >= 0) env[index] = entry;
    else env.push(entry);
  };
  const withoutSettings = (revision) => {
    revision.containers[0].env = envOf(revision).filter(({ name }) => name !== settingsName);
  };
  const settingsSecretId = (desired) => previewEnvironmentSecretId(desired.environment_id, "settings");
  const spellings = (id) => [
    id,
    `projects/deskohub-workspace-sandbox/secrets/${id}`,
    `projects/759037106024/secrets/${id}`,
  ];
  const pinned = (secret, version = "1") => ({
    name: settingsName,
    valueSource: { secretKeyRef: { secret, version } },
  });
  const secretVolume = (secret, version = "1") => ({
    name: "settings-vol",
    secret: { secret, items: [{ version, path: "settings" }] },
  });
  const revisionIdOf = (revision) => revision.name.split("/").at(-1);
  const check = (revision, role, desired) =>
    checkServiceRevision(revision, { role, desired, revisionId: revisionIdOf(revision) });

  test("the synthetic fixture pins application settings version 1 on api and tasks-worker only", () => {
    const desired = desiredFor(17, sha("a"));
    const expectedId = settingsSecretId(desired);
    for (const role of settingsRoles) {
      const { revision } = deployed(desired, role);
      const entry = settingsOf(revision);
      assert.ok(entry, role);
      assert.equal(Object.hasOwn(entry, "value"), false, role);
      assert.equal(entry.valueSource.secretKeyRef.version, "1", role);
      assert.ok(spellings(expectedId).includes(entry.valueSource.secretKeyRef.secret), role);
      assert.equal(check(revision, role, desired).bindings.role, role);
    }
    const { revision: tasks } = deployed(desired, "tasks-worker");
    const { revision: scheduler } = deployed(desired, "scheduler-worker");
    // Scheduler-worker shares the worker Google service account with tasks-worker
    // yet omits the WORKSPACE_PREVIEW_APPLICATION_SETTINGS env binding.
    assert.equal(scheduler.serviceAccount, tasks.serviceAccount);
    assert.equal(settingsOf(scheduler), undefined);
    assert.ok(
      envOf(scheduler).every(
        (item) => !spellings(expectedId).includes(item.valueSource?.secretKeyRef?.secret)
      )
    );
    assert.equal(scheduler.volumes, undefined);
    assert.equal(check(scheduler, "scheduler-worker", desired).bindings.role, "scheduler-worker");
  });

  test("accepts short, project ID and project number spellings on api and tasks-worker without leaking", async () => {
    const desired = desiredFor(17, sha("a"));
    const own = settingsSecretId(desired);
    for (const secret of spellings(own)) {
      const world = sandbox();
      world.putAll(desired);
      for (const role of settingsRoles) {
        const { revision } = world.put(desired, role);
        setSettings(revision, pinned(secret, "1"));
        assert.equal(check(revision, role, desired).bindings.role, role, `${role} ${secret}`);
      }
      const observed = await observe(world, desired);
      for (const role of roles) {
        assert.equal(observed[role].state, "present", `${role} ${secret}`);
        assert.equal(observed[role].value.ready, true, `${role} ${secret}`);
      }
      const text = JSON.stringify(observed);
      for (const leak of [settingsName, own, "-settings", "secretmanager"]) {
        assert.ok(!text.includes(leak), leak);
      }
      assert.ok(world.calls.every(({ url }) => url.startsWith("https://run.googleapis.com/v2/projects/")));
    }
  });

  for (const role of settingsRoles) {
    describe(`${role} refuses anything but exactly one version 1 pin of its PR settings secret`, () => {
      const desired = desiredFor(17, sha("a"));
      const own = settingsSecretId(desired);
      const cases = {
        "service-unscoped": {
          missing: (revision) => withoutSettings(revision),
          "plain value": (revision) => setSettings(revision, { name: settingsName, value: "stub-settings-placeholder" }),
          "empty plain value": (revision) => setSettings(revision, { name: settingsName, value: "" }),
          "omitted plain value": (revision) => setSettings(revision, { name: settingsName }),
          "another PR settings secret": (revision) =>
            setSettings(revision, pinned(settingsSecretId(desiredFor(18, sha("a"))))),
          "prefix PR settings secret": (revision) =>
            setSettings(revision, pinned(settingsSecretId(desiredFor(1, sha("a"))))),
          "own database secret": (revision) =>
            setSettings(revision, pinned(previewEnvironmentSecretId(desired.environment_id, "database"))),
          "own runtime secret": (revision) =>
            setSettings(revision, pinned(previewDeploymentSecret(desired.environment_id, "dpl_pr17").secretId)),
          "other purpose on same PR": (revision) =>
            setSettings(revision, pinned(previewEnvironmentSecretId(desired.environment_id, "settings-next"))),
          "pilot signing secret": (revision) => setSettings(revision, pinned("workspace-backend-preview-signing")),
          "nightly signing secret": (revision) => setSettings(revision, pinned("workspace-nightly-signing")),
          "foreign project number": (revision) =>
            setSettings(revision, pinned(`projects/759037106025/secrets/${own}`)),
          "foreign project ID": (revision) =>
            setSettings(revision, pinned(`projects/deskohub-workspace-production/secrets/${own}`)),
          "version resource name in secret": (revision) =>
            setSettings(revision, pinned(`projects/759037106024/secrets/${own}/versions/1`)),
          latest: (revision) => setSettings(revision, pinned(own, "latest")),
          alias: (revision) => setSettings(revision, pinned(own, "current")),
          "version 2": (revision) => setSettings(revision, pinned(own, "2")),
          "version 0": (revision) => setSettings(revision, pinned(own, "0")),
          "padded version": (revision) => setSettings(revision, pinned(own, "01")),
          "plus-signed version": (revision) => setSettings(revision, pinned(own, "+1")),
          "leading space version": (revision) => setSettings(revision, pinned(own, " 1")),
          "trailing space version": (revision) => setSettings(revision, pinned(own, "1 ")),
          "numeric version": (revision) => setSettings(revision, pinned(own, 1)),
          "array version": (revision) => setSettings(revision, pinned(own, ["1"])),
          "null version": (revision) => setSettings(revision, pinned(own, null)),
          "empty version": (revision) => setSettings(revision, pinned(own, "")),
          "full version resource name": (revision) =>
            setSettings(revision, pinned(own, `projects/759037106024/secrets/${own}/versions/1`)),
          "missing version": (revision) =>
            setSettings(revision, { name: settingsName, valueSource: { secretKeyRef: { secret: own } } }),
        },
        "service-malformed": {
          duplicated: (revision) => envOf(revision).push(pinned(own)),
          "conflicting plain and secret entries": (revision) =>
            envOf(revision).push({ name: settingsName, value: "stub-settings-placeholder" }),
          "value beside valueSource": (revision) => {
            settingsOf(revision).value = "stub-settings-placeholder";
          },
          "empty valueSource": (revision) => setSettings(revision, { name: settingsName, valueSource: {} }),
          "null secretKeyRef": (revision) =>
            setSettings(revision, { name: settingsName, valueSource: { secretKeyRef: null } }),
          "array secretKeyRef": (revision) =>
            setSettings(revision, { name: settingsName, valueSource: { secretKeyRef: [own, "1"] } }),
        },
      };
      for (const [reason, group] of Object.entries(cases)) {
        for (const [label, mutate] of Object.entries(group)) {
          test(`${reason}: ${label}`, async () => {
            const world = sandbox();
            world.putAll(desired);
            mutate(world.put(desired, role).revision);
            const observed = await observe(world, desired);
            assert.deepEqual(observed[role], { state: "unknown", reason }, label);
            for (const other of roles.filter((name) => name !== role)) {
              assert.equal(observed[other].value.ready, true, other);
            }
          });
        }
      }
    });
  }

  test("refuses inherited application settings secret reference fields on api and tasks-worker", () => {
    const desired = desiredFor(17, sha("a"));
    const own = settingsSecretId(desired);
    for (const role of settingsRoles) {
      for (const valueSource of [
        Object.create({ secretKeyRef: { secret: own, version: "1" } }),
        { secretKeyRef: Object.create({ secret: own, version: "1" }) },
        { secretKeyRef: Object.assign(Object.create({ version: "1" }), { secret: own }) },
        { secretKeyRef: Object.assign(Object.create({ secret: own }), { version: "1" }) },
      ]) {
        const { revision } = deployed(desired, role);
        setSettings(revision, { name: settingsName, valueSource });
        assert.throws(() => check(revision, role, desired), { reason: "service-malformed" }, role);
      }
    }
  });

  describe("scheduler-worker forbids WORKSPACE_PREVIEW_APPLICATION_SETTINGS in every form", () => {
    const desired = desiredFor(17, sha("a"));
    const own = settingsSecretId(desired);
    const entries = {
      "short own settings ref": pinned(own),
      "project ID own settings ref": pinned(`projects/deskohub-workspace-sandbox/secrets/${own}`),
      "project number own settings ref": pinned(`projects/759037106024/secrets/${own}`),
      "version 2 own settings ref": pinned(own, "2"),
      "unpinned own settings ref": pinned(own, "latest"),
      "foreign PR settings ref": pinned(settingsSecretId(desiredFor(18, sha("a")))),
      "pilot signing ref": pinned("workspace-backend-preview-signing"),
      "own database ref": pinned(previewEnvironmentSecretId(desired.environment_id, "database")),
      "plain value": { name: settingsName, value: "stub-settings-placeholder" },
      "empty plain value": { name: settingsName, value: "" },
      "omitted plain value": { name: settingsName },
      "empty valueSource": { name: settingsName, valueSource: {} },
      "value beside valueSource": {
        name: settingsName,
        value: "stub-settings-placeholder",
        valueSource: { secretKeyRef: { secret: own, version: "1" } },
      },
    };
    for (const [label, entry] of Object.entries(entries)) {
      test(label, async () => {
        const world = sandbox();
        world.putAll(desired);
        envOf(world.put(desired, "scheduler-worker").revision).push(entry);
        const observed = await observe(world, desired);
        assert.deepEqual(observed["scheduler-worker"], { state: "unknown", reason: "service-conflicting" }, label);
        for (const other of settingsRoles) {
          assert.equal(observed[other].value.ready, true, other);
        }
      });
    }
  });

  describe("forbids individual settings and origin overrides on every role in every form", () => {
    const desired = desiredFor(17, sha("a"));
    const ownSettings = settingsSecretId(desired);
    const ownOther = previewEnvironmentSecretId(desired.environment_id, "other");
    const forbiddenNames = [
      "BETTER_AUTH_SECRETS",
      "CHECKOUT_PAY_STATE_KEYS",
      "RESERVATION_ACCESS_TOKEN_SECRET",
      "ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID",
      "ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_1",
      "ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_2026",
      "ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_",
      "WORKSPACE_PUBLIC_ORIGIN",
      "IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID",
    ];
    const forms = (name) => ({
      plain: { name, value: "https://override.invalid" },
      empty: { name, value: "" },
      omitted: { name },
      "own settings secret": { name, valueSource: { secretKeyRef: { secret: ownSettings, version: "1" } } },
      "own other secret": { name, valueSource: { secretKeyRef: { secret: ownOther, version: "1" } } },
      "foreign secret": { name, valueSource: { secretKeyRef: { secret: "workspace-backend-preview-signing", version: "1" } } },
      "empty valueSource": { name, valueSource: {} },
      "value beside valueSource": {
        name,
        value: "stub-override",
        valueSource: { secretKeyRef: { secret: ownOther, version: "1" } },
      },
    });
    for (const role of roles) {
      for (const name of forbiddenNames) {
        test(`${role} refuses ${name} in every form`, async () => {
          for (const [label, entry] of Object.entries(forms(name))) {
            const world = sandbox();
            world.putAll(desired);
            envOf(world.put(desired, role).revision).push(entry);
            const observed = await observe(world, desired);
            assert.deepEqual(observed[role], { state: "unknown", reason: "service-conflicting" }, `${role} ${name} ${label}`);
            assert.ok(!JSON.stringify(observed).includes("override.invalid"));
            for (const other of roles.filter((each) => each !== role)) {
              assert.equal(observed[other].value.ready, true, other);
            }
          }
        });
      }
    }

    test("replacing WORKSPACE_PREVIEW_APPLICATION_SETTINGS with BETTER_AUTH_SECRETS is refused as conflicting", async () => {
      for (const role of settingsRoles) {
        const world = sandbox();
        world.putAll(desired);
        const { revision } = world.put(desired, role);
        setSettings(revision, {
          name: "BETTER_AUTH_SECRETS",
          valueSource: { secretKeyRef: { secret: ownSettings, version: "1" } },
        });
        assert.deepEqual((await observe(world, desired))[role], {
          state: "unknown",
          reason: "service-conflicting",
        });
      }
    });

    test("retiring, drained and retained revisions reject individual overrides on every role", async () => {
      const stale = desiredFor(17, sha("a"));
      const current = desiredFor(17, sha("b"));
      for (const [name, entry] of [
        ["BETTER_AUTH_SECRETS", { name: "BETTER_AUTH_SECRETS", valueSource: { secretKeyRef: { secret: settingsSecretId(current), version: "1" } } }],
        ["WORKSPACE_PUBLIC_ORIGIN", { name: "WORKSPACE_PUBLIC_ORIGIN", value: "https://override.invalid" }],
        ["ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_1", { name: "ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_1", value: "stub" }],
      ]) {
        const world = sandbox();
        world.putAll(current);
        for (const role of roles) {
          envOf(world.put(current, role).revision).push(entry);
        }
        const options = { desired: current, accessToken, request: world.request };
        const retiring = await observeRetiringServices(options);
        for (const role of roles) {
          assert.deepEqual(retiring[role], { state: "unknown", reason: "service-conflicting" }, `${role} ${name}`);
          await assert.rejects(observeDrainedService({ ...options, role }), { reason: "service-conflicting" });
        }
        for (const role of roles) {
          const { revision } = deployed(stale, role);
          envOf(revision).push(entry);
          assert.throws(() => check(revision, role, current), { reason: "service-conflicting" }, `${role} ${name}`);
        }
      }
    });
  });

  describe("forbids duplicate or alternate settings secret references in other env vars or volumes on every role", () => {
    const desired = desiredFor(17, sha("a"));
    const own = settingsSecretId(desired);
    for (const role of roles) {
      for (const secret of spellings(own)) {
        test(`${role} refuses alternate env var referencing ${secret}`, async () => {
          for (const version of ["1", "2"]) {
            const world = sandbox();
            world.putAll(desired);
            envOf(world.put(desired, role).revision).push({
              name: "ALT_SETTINGS_SECRET",
              valueSource: { secretKeyRef: { secret, version } },
            });
            const observed = await observe(world, desired);
            assert.deepEqual(observed[role], { state: "unknown", reason: "service-unscoped" });
          }
        });

        test(`${role} refuses secret volume referencing ${secret}`, async () => {
          const world = sandbox();
          world.putAll(desired);
          world.put(desired, role).revision.volumes = [secretVolume(secret, "1")];
          const observed = await observe(world, desired);
          assert.deepEqual(observed[role], { state: "unknown", reason: "service-unscoped" });
        });
      }
    }

    test("refuses a malformed or inherited secret volume", () => {
      const { revision } = deployed(desired, "api");
      for (const volumes of [
        [Object.create({ secret: { secret: own, items: [{ version: "1", path: "s" }] } })],
        [{ name: "v", secret: null }],
        [{ name: "v", secret: Object.create({ secret: own, items: [{ version: "1", path: "s" }] }) }],
      ]) {
        revision.volumes = volumes;
        assert.throws(() => check(revision, "api", desired), { reason: "service-malformed" });
      }
    });

    test("still allows an unrelated PR-scoped pinned secret volume", () => {
      const { revision } = deployed(desired, "api");
      revision.volumes = [secretVolume(previewEnvironmentSecretId(desired.environment_id, "other"), "1")];
      assert.equal(check(revision, "api", desired).bindings.role, "api");
    });
  });

  test("retiring, drained and retained revisions enforce the application settings secret boundary", async () => {
    const world = sandbox();
    const stale = desiredFor(17, sha("a"));
    const current = desiredFor(17, sha("b"));
    world.putAll(current);
    const options = { desired: current, accessToken, request: world.request };

    const retiring = await observeRetiringServices(options);
    for (const role of roles) {
      assert.equal(retiring[role].state, "present", role);
      const drained = await observeDrainedService({ ...options, role });
      assert.equal(drained.healthy, true, role);
    }

    // Drift on retiring and drained services.
    for (const role of settingsRoles) {
      setSettings(world.put(current, role).revision, pinned(settingsSecretId(current), "2"));
    }
    envOf(world.put(current, "scheduler-worker").revision).push(pinned(settingsSecretId(current), "1"));
    const drifted = await observeRetiringServices(options);
    for (const role of settingsRoles) {
      assert.deepEqual(drifted[role], { state: "unknown", reason: "service-unscoped" }, role);
      await assert.rejects(observeDrainedService({ ...options, role }), { reason: "service-unscoped" });
    }
    assert.deepEqual(drifted["scheduler-worker"], { state: "unknown", reason: "service-conflicting" });
    await assert.rejects(observeDrainedService({ ...options, role: "scheduler-worker" }), {
      reason: "service-conflicting",
    });

    // Retained (superseded) revisions checked against the incoming head's desired environment.
    for (const role of roles) {
      const { revision } = deployed(stale, role);
      assert.equal(check(revision, role, current).bindings.commit, sha("a"), role);
      if (role === "scheduler-worker") {
        envOf(revision).push({
          name: "EXTRA_SETTINGS",
          valueSource: { secretKeyRef: { secret: settingsSecretId(stale), version: "1" } },
        });
        assert.throws(() => check(revision, role, current), { reason: "service-unscoped" });
        envOf(revision).pop();
        envOf(revision).push(pinned(settingsSecretId(stale), "1"));
        assert.throws(() => check(revision, role, current), { reason: "service-conflicting" });
      } else {
        setSettings(revision, pinned(settingsSecretId(stale), "2"));
        assert.throws(() => check(revision, role, current), { reason: "service-unscoped" }, role);
        withoutSettings(revision);
        assert.throws(() => check(revision, role, current), { reason: "service-unscoped" }, role);
      }
    }
  });

  test("concurrent PRs keep application settings secret checks isolated per PR", async () => {
    const world = sandbox();
    const first = desiredFor(17, sha("a"));
    const second = desiredFor(18, sha("a"), "feat/other");
    world.putAll(first);
    world.putAll(second);
    setSettings(world.put(second, "api").revision, pinned(settingsSecretId(first), "1"));
    const [a, b] = await Promise.all([observe(world, first), observe(world, second)]);
    for (const role of roles) assert.equal(a[role].value.ready, true, role);
    assert.deepEqual(b.api, { state: "unknown", reason: "service-unscoped" });
    assert.equal(b["tasks-worker"].value.ready, true);
    assert.equal(b["scheduler-worker"].value.ready, true);
  });

  test("keeps the existing bindings shape and preserves other guards' refusal reasons", async () => {
    const desired = desiredFor(17, sha("a"));
    for (const role of roles) {
      const { revision } = deployed(desired, role);
      const expectedKeys = [
        "branchTag",
        ...(role === "tasks-worker" ? ["callbackOriginDigest"] : []),
        "commit",
        "databaseEndpoint",
        "databaseVersion",
        "deployment",
        "neonBranch",
        "role",
        "stage",
        "workerOrigin",
      ];
      assert.deepEqual(Object.keys(check(revision, role, desired).bindings).sort(), expectedKeys, role);
    }

    const guardCases = {
      "service-malformed": (revision) => {
        envOf(revision).find(({ name }) => name === "WORKSPACE_PREVIEW_DEPLOYMENT_ID").value = "https://evil.invalid";
      },
      "service-conflicting": (revision) => {
        envOf(revision).find(({ name }) => name === "WORKSPACE_SERVICE_ROLE").value = "scheduler-worker";
      },
      "service-foreign": (revision) => {
        revision.labels[previewEnvironmentLabels.environment] = "wp-000000-17";
      },
      "service-ambiguous": (revision) => {
        revision.containers.push(structuredClone(revision.containers[0]));
      },
    };
    for (const role of settingsRoles) {
      for (const [reason, mutate] of Object.entries(guardCases)) {
        const world = sandbox();
        world.putAll(desired);
        const { revision } = world.put(desired, role);
        withoutSettings(revision);
        mutate(revision);
        assert.deepEqual((await observe(world, desired))[role], { state: "unknown", reason }, `${role} ${reason}`);
      }
    }
  });
});
