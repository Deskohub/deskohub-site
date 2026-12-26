import { callbackOriginDigest } from "./cloud-run.test-utils.mjs";
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  deleteDrainedPreviewService, deletionPollBudget, drainedServiceKeys, readDrainedPreviewService,
} from "./service-deletion.mjs";
import {
  accessToken, deletionSandbox, desiredFor, doneOperation, operationName, pendingOperation, readerOptions, roles,
  serviceName, serviceType, sha,
} from "./service-deletion.test-utils.mjs";

const servicePath = (world, role) => `/v2/${serviceName(world.desired, role)}`;

/** Reads the role's evidence, then deletes it with `authorize` and no pauses. */
const remove = async (world, role, { authorize = () => true, service, ...extra } = {}) => {
  const evidence = service ?? await readDrainedPreviewService(readerOptions(world, role));
  world.calls.length = 0;
  const waits = [];
  const deleted = await deleteDrainedPreviewService(readerOptions(world, role, {
    service: evidence, authorize, wait: async (ms) => { waits.push(ms); }, ...extra,
  }));
  return { deleted, evidence, waits };
};

const methods = (world) => world.calls.map(({ options }) => options.method);
const deletes = (world) => world.calls.filter(({ options }) => options.method === "DELETE");

const applicationSettingsVariable = "WORKSPACE_PREVIEW_APPLICATION_SETTINGS";

// Scheduler-worker omits the WORKSPACE_PREVIEW_APPLICATION_SETTINGS env binding
// even though it shares the worker Google service account with tasks-worker,
// carrying only its database and runtime pins.
const secretReference = ({ revision, role }) =>
  revision.containers[0].env.find(({ name }) => name === (
    role === "scheduler-worker" ? "DATABASE_URL" : applicationSettingsVariable
  )).valueSource.secretKeyRef;

describe("readDrainedPreviewService", () => {
  test("reports the exact evidence of each role's drained first deployment", async () => {
    const world = deletionSandbox();
    for (const role of roles) {
      const evidence = await readDrainedPreviewService(readerOptions(world, role));
      const { service } = world.drained[role];
      assert.deepEqual(evidence, {
        uid: service.uid,
        etag: service.etag,
        createTime: service.createTime,
        policyEtag: "BwYh3Q5rM9E=",
        commitSha: sha("a"),
        imageDigest: `sha256:${"d".repeat(64)}`,
        deploymentId: "dpl_pr17",
        branchId: "br-pr-17",
        databaseEndpoint: "b".repeat(64),
        callbackOriginDigest: role === "tasks-worker" ? callbackOriginDigest(readerOptions(world, role).desired) : null,
      });
      assert.deepEqual(Object.keys(evidence), drainedServiceKeys);
    }
    // Reads stay within the one role's own service.
    assert.ok(world.calls.every(({ options }) => options.method === "GET" && options.redirect === "error"));
    assert.equal(new Set(world.calls.map(({ url }) => new URL(url).pathname.split(/[/:]/)[7])).size, roles.length);
  });

  test("accepts an explicit empty binding list and version 3", async () => {
    const world = deletionSandbox();
    Object.assign(world.drained.api.policy, { version: 3, bindings: [] });
    assert.ok(await readDrainedPreviewService(readerOptions(world, "api")));
  });

  test("refuses invalid input without any request", async () => {
    const world = deletionSandbox();
    const other = deletionSandbox(desiredFor(17, sha("a")));
    const tampered = structuredClone(world.desired);
    tampered.resources.services.api = tampered.resources.services["tasks-worker"];
    const foreignProject = structuredClone(world.desired);
    foreignProject.resources.project = "deskohub-workspace-production";
    for (const options of [
      undefined, null, "api", [],
      { ...readerOptions(world, "api"), [Symbol("extra")]: 1 },
      { ...readerOptions(world, "api"), get role(){ throw new Error("never read"); } },
      { ...readerOptions(world, "api"), extra: true },
      { desired: world.desired, role: "api", accessToken },
      readerOptions(world, "API"),
      readerOptions(world, "__proto__"),
      readerOptions(world, "worker"),
      readerOptions(world, ["api"]),
      { ...readerOptions(world, "api"), desired: tampered },
      { ...readerOptions(world, "api"), desired: foreignProject },
      { ...readerOptions(world, "api"), desired: { ...world.desired, environment_id: "wp-other-17" } },
      { ...readerOptions(world, "api"), accessToken: "bad token" },
      { ...readerOptions(world, "api"), accessToken: "" },
      { ...readerOptions(world, "api"), request: "fetch" },
      { ...readerOptions(world, "api"), request: undefined },
    ]) {
      assert.equal(await readDrainedPreviewService(options), undefined);
    }
    assert.equal(world.calls.length, 0);
    assert.equal(other.calls.length, 0);
  });

  test("refuses anything but a healthy, private, PR-owned first deployment", async () => {
    const env = (name) => ({ revision }) => revision.containers[0].env.find((item) => item.name === name);
    for (const [label, change] of [
      ["absent service", ({ world, role }) => world.resources.delete(serviceName(world.desired, role))],
      ["absent revision", ({ world, revision }) => world.resources.delete(revision.name)],
      ["absent policy", ({ world, role }) => world.resources.delete(`${serviceName(world.desired, role)}:getIamPolicy`)],
      ["later generation", ({ service }) => { service.generation = "2"; service.observedGeneration = "2"; }],
      ["unobserved generation", ({ service }) => { service.observedGeneration = "0"; }],
      ["later database version", (live) => { env("DATABASE_URL")(live).valueSource.secretKeyRef.version = "2"; }],
      ["foreign secret", (live) => { secretReference(live).secret = "wp-other-17-settings"; }],
      ["unpinned secret", (live) => { secretReference(live).version = "latest"; }],
      ["scheduler application settings env", ({ revision, role, world }) => {
        if (role === "scheduler-worker") {
          revision.containers[0].env.push({
            name: applicationSettingsVariable,
            valueSource: {
              secretKeyRef: {
                secret: `${world.desired.environment_id}-settings`,
                version: "1",
              },
            },
          });
        } else {
          revision.containers[0].env = revision.containers[0].env.filter(
            ({ name }) => name !== applicationSettingsVariable
          );
        }
      }],
      ["individual BETTER_AUTH_SECRETS literal override", ({ revision }) => {
        revision.containers[0].env.push({ name: "BETTER_AUTH_SECRETS", value: "1:stub" });
      }],
      ["individual BETTER_AUTH_SECRETS secret override", ({ revision, world }) => {
        revision.containers[0].env.push({
          name: "BETTER_AUTH_SECRETS",
          valueSource: { secretKeyRef: { secret: `${world.desired.environment_id}-settings`, version: "1" } },
        });
      }],
      ["individual WORKSPACE_PUBLIC_ORIGIN override", ({ revision }) => {
        revision.containers[0].env.push({ name: "WORKSPACE_PUBLIC_ORIGIN", value: "https://override.invalid" });
      }],
      ["individual ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_* override", ({ revision }) => {
        revision.containers[0].env.push({ name: "ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_1", value: "stub-key" });
      }],
      ["foreign runtime", ({ revision }) => { revision.serviceAccount = desiredFor(192, sha("a")).resources.service_accounts.api; }],
      ["foreign image", ({ revision }) => { revision.containers[0].image = `europe-docker.pkg.dev/x/y@sha256:${"d".repeat(64)}`; }],
      ["foreign labels", ({ world, service }) => { service.labels[Object.keys(world.desired.resources.labels)[0]] = "other"; }],
      ["other head", (live) => { env("WORKSPACE_PREVIEW_COMMIT_SHA")(live).value = sha("b"); }],
      ["other branch tag", (live) => { env("WORKSPACE_PREVIEW_BRANCH_TAG")(live).value = "b-000000000000"; }],
      ["deleting", ({ service }) => { service.deleteTime = "2026-12-01T00:00:00Z"; }],
      ["reconciling", ({ service }) => { service.reconciling = true; }],
      ["unready revision", ({ revision }) => { revision.conditions = [{ type: "Ready", state: "CONDITION_FAILED" }]; }],
      ["untagged", ({ service }) => { for (const status of service.trafficStatuses) delete status.tag; }],
      ["split traffic", ({ service }) => { service.trafficStatuses[0].percent = 50; }],
      ["public by flag", ({ service }) => { service.invokerIamDisabled = true; }],
      ["public invoker", ({ policy }) => { policy.bindings = [{ role: "roles/run.invoker", members: ["allUsers"] }]; }],
      ["own invoker left", ({ world, role, policy }) => {
        policy.bindings = [{ role: "roles/run.invoker", members: [`serviceAccount:${world.desired.resources.service_accounts["tasks-invoker"]}`] }];
        if (role !== "tasks-worker") policy.bindings[0].members[0] = `serviceAccount:${world.desired.resources.service_accounts["scheduler-invoker"]}`;
      }],
      ["extra grant", ({ policy }) => { policy.bindings = [{ role: "roles/run.viewer", members: ["user:someone@example.invalid"] }]; }],
      ["conditional grant", ({ policy }) => {
        policy.bindings = [{ role: "roles/run.viewer", members: ["user:someone@example.invalid"], condition: { expression: "false" } }];
      }],
      ["audit config", ({ policy }) => { policy.auditConfigs = []; }],
      ["unknown policy version", ({ policy }) => { policy.version = 2; }],
      ["missing policy etag", ({ policy }) => { delete policy.etag; }],
      ["non-canonical policy etag", ({ policy }) => { policy.etag = "BwYh3Q5rM9E"; }],
      ["missing service etag", ({ service }) => { delete service.etag; }],
      ["spaced service etag", ({ service }) => { service.etag = "a b"; }],
      ["missing revision uid", ({ revision }) => { delete revision.uid; }],
      ["missing revision etag", ({ revision }) => { delete revision.etag; }],
      ["malformed uid", ({ service }) => { service.uid = "not-a-uid"; }],
      ["malformed create time", ({ service }) => { service.createTime = "2026-02-30T00:00:00Z"; }],
    ]) {
      for (const role of roles) {
        const world = deletionSandbox();
        change({ world, role, ...world.drained[role] });
        assert.equal(await readDrainedPreviewService(readerOptions(world, role)), undefined, `${label} ${role}`);
        assert.ok(world.calls.every(({ options }) => options.method === "GET"));
      }
    }
  });

  test("a sibling's state never affects or reaches another role", async () => {
    for (const role of roles) {
      const world = deletionSandbox();
      for (const sibling of roles.filter((each) => each !== role)) {
        world.resources.delete(serviceName(world.desired, sibling));
      }
      assert.ok(await readDrainedPreviewService(readerOptions(world, role)));
      assert.ok(world.calls.every(({ url }) => new URL(url).pathname.startsWith(servicePath(world, role))));
    }
  });

  test("a provider failure reports nothing", async () => {
    const world = deletionSandbox();
    world.hooks.push(() => { throw new Error(`boom ${accessToken}`); });
    assert.equal(await readDrainedPreviewService(readerOptions(world, "api")), undefined);
  });
});

describe("deleteDrainedPreviewService", () => {
  test("deletes each role's service once, pinned to its etag, and confirms NOT_FOUND", async () => {
    for (const role of roles) {
      const world = deletionSandbox();
      const order = [];
      const { deleted, evidence, waits } = await remove(world, role, {
        authorize: () => { order.push(world.calls.length); return true; },
      });
      assert.equal(deleted, true);
      // One read, the decision, one read, one DELETE, one poll, one readback.
      assert.deepEqual(order, [3]);
      assert.deepEqual(methods(world), ["GET", "GET", "GET", "GET", "GET", "GET", "DELETE", "GET", "GET"]);
      const [del] = deletes(world);
      const url = new URL(del.url);
      assert.equal(url.pathname, servicePath(world, role));
      assert.deepEqual([...url.searchParams], [["etag", evidence.etag]]);
      assert.equal(del.options.redirect, "error");
      assert.equal(del.options.body, undefined);
      assert.equal(world.calls[7].url, `https://run.googleapis.com/v2/${operationName()}`);
      assert.equal(world.calls[8].url, `https://run.googleapis.com${servicePath(world, role)}`);
      assert.deepEqual(waits, [deletionPollBudget.intervalMs]);
      // Siblings are untouched and never addressed.
      for (const sibling of roles.filter((each) => each !== role)) {
        assert.ok(world.resources.has(serviceName(world.desired, sibling)));
        assert.ok(world.calls.every(({ url: each }) => !each.includes(`/${world.desired.resources.services[sibling]}`)));
      }
    }
  });

  test("accepts an operation that is already done, named by project ID or number", async () => {
    for (const project of ["deskohub-workspace-sandbox", undefined]) {
      const world = deletionSandbox();
      world.deleteResponse = (role) => Response.json(doneOperation(world, world.desired, role, {
        ...(project ? { name: operationName("op-1", project) } : {}),
      }));
      const { deleted, waits } = await remove(world, "scheduler-worker");
      assert.equal(deleted, true);
      assert.deepEqual(waits, []);
      assert.deepEqual(methods(world).slice(6), ["DELETE", "GET"]);
    }
  });

  test("follows a slow operation within the poll budget", async () => {
    const world = deletionSandbox();
    world.polls.unshift(...Array.from({ length: deletionPollBudget.reads - 1 }, () =>
      (role) => Response.json(pendingOperation(world, world.desired, role, { done: false }))));
    const { deleted, waits } = await remove(world, "api");
    assert.equal(deleted, true);
    assert.equal(waits.length, deletionPollBudget.reads);
  });

  test("gives up after the poll budget without a readback", async () => {
    const world = deletionSandbox();
    world.polls.length = 0;
    for (let index = 0; index < deletionPollBudget.reads + 5; index += 1) {
      world.polls.push((role) => Response.json(pendingOperation(world, world.desired, role)));
    }
    const { deleted, waits } = await remove(world, "api");
    assert.equal(deleted, false);
    assert.equal(waits.length, deletionPollBudget.reads);
    assert.equal(methods(world).filter((method) => method === "GET").length, 6 + deletionPollBudget.reads);
  });

  test("refuses invalid input without any request or decision", async () => {
    const world = deletionSandbox();
    const evidence = await readDrainedPreviewService(readerOptions(world, "api"));
    world.calls.length = 0;
    let asked = 0;
    const authorize = () => { asked += 1; return true; };
    const base = readerOptions(world, "api", { service: evidence, authorize });
    for (const options of [
      undefined, null, "api",
      { ...base, extra: true },
      { ...base, service: undefined },
      { ...base, service: { ...evidence, extra: "x" } },
      { ...base, service: { ...evidence, uid: 1 } },
      { ...base, service: Object.fromEntries(Object.entries(evidence).slice(1)) },
      { ...base, authorize: true },
      { ...base, authorize: undefined },
      { ...base, wait: undefined },
      { ...base, role: "worker" },
      { ...base, accessToken: "bad token" },
      { ...base, request: null },
      { ...base, desired: desiredFor(18, sha("a")), service: evidence, extraDesired: true },
    ]) {
      assert.equal(await deleteDrainedPreviewService(options), false);
    }
    assert.equal(world.calls.length, 0);
    assert.equal(asked, 0);
  });

  test("stale or foreign evidence never reaches a decision or a DELETE", async () => {
    for (const role of roles) {
      const world = deletionSandbox();
      const evidence = await readDrainedPreviewService(readerOptions(world, role));
      const sibling = await readDrainedPreviewService(readerOptions(world, roles.find((each) => each !== role)));
      const stale = [
        sibling,
        ...drainedServiceKeys.map((key) => ({ ...evidence, [key]: `${evidence[key]}x` })),
      ];
      for (const service of stale) {
        let asked = false;
        const { deleted } = await remove(world, role, { service, authorize: () => { asked = true; return true; } });
        assert.equal(deleted, false);
        assert.equal(asked, false);
        assert.equal(deletes(world).length, 0);
      }
    }
  });

  test("evidence read from another PR's desired environment cannot delete this one", async () => {
    const world = deletionSandbox();
    const other = deletionSandbox(desiredFor(18, sha("a")));
    const evidence = await readDrainedPreviewService(readerOptions(other, "api"));
    const { deleted } = await remove(world, "api", { service: evidence });
    assert.equal(deleted, false);
    assert.equal(deletes(world).length, 0);
  });

  test("only an explicit true authorizes the DELETE", async () => {
    for (const authorize of [
      () => false, () => "true", () => 1, () => ({}), () => undefined, async () => "yes", async () => false,
      () => { throw new Error("refused"); }, async () => { throw new Error("refused"); },
    ]) {
      const world = deletionSandbox();
      const { deleted } = await remove(world, "api", { authorize });
      assert.equal(deleted, false);
      // No second read and no DELETE after a refusal.
      assert.equal(world.calls.length, 3);
    }
    const world = deletionSandbox();
    assert.equal((await remove(world, "api", { authorize: async () => true })).deleted, true);
  });

  test("any drift while deciding blocks the DELETE", async () => {
    for (const [label, change] of [
      ["service etag", ({ service }) => { service.etag = '"svc-moved"'; }],
      ["service uid", ({ service }) => { service.uid = "00000000-0000-4000-8000-000000000000"; }],
      ["image digest", ({ revision }) => {
        revision.containers[0].image = revision.containers[0].image.replace(/sha256:.*/, `sha256:${"e".repeat(64)}`);
      }],
      ["secret pin", (live) => { secretReference(live).version = "3"; }],
      ["generation", ({ service }) => { service.generation = "2"; service.observedGeneration = "2"; }],
      ["revision etag", ({ revision }) => { revision.etag = '"rev-moved"'; }],
      ["revision uid", ({ revision }) => { revision.uid = "00000000-0000-4000-8000-000000000001"; }],
      ["policy etag", ({ policy }) => { policy.etag = "BwYh3Q4qL8E="; }],
      ["policy grant", ({ policy }) => { policy.bindings = [{ role: "roles/run.invoker", members: ["allAuthenticatedUsers"] }]; }],
      ["service gone", ({ world, role }) => { world.resources.delete(serviceName(world.desired, role)); }],
    ]) {
      for (const role of roles) {
        const world = deletionSandbox();
        const live = world.drained[role];
        const { deleted } = await remove(world, role, {
          authorize: () => { change({ world, role, ...live }); return true; },
        });
        assert.equal(deleted, false, `${label} ${role}`);
        assert.equal(deletes(world).length, 0, `${label} ${role}`);
      }
    }
  });

  test("a refused, conflicting or unreadable DELETE is final", async () => {
    for (const response of [
      () => Response.json({ error: { code: 409, status: "ABORTED" } }, { status: 409 }),
      () => Response.json({ error: { code: 412, status: "FAILED_PRECONDITION" } }, { status: 412 }),
      () => Response.json({ error: { code: 403, status: "PERMISSION_DENIED" } }, { status: 403 }),
      () => Response.json({ error: { code: 404, status: "NOT_FOUND" } }, { status: 404 }),
      () => Response.json({ error: { code: 500, status: "INTERNAL" } }, { status: 500 }),
      () => new Response("not json", { status: 200 }),
      () => new Response(null, { status: 302, headers: { location: "https://example.invalid/" } }),
      () => Response.json([], { status: 200 }),
      () => { throw new Error(`network ${accessToken}`); },
    ]) {
      const world = deletionSandbox();
      world.deleteResponse = response;
      const { deleted } = await remove(world, "tasks-worker");
      assert.equal(deleted, false);
      // No retry, poll or readback.
      assert.deepEqual(methods(world).slice(6), ["DELETE"]);
    }
  });

  test("an etag Cloud Run no longer holds conflicts", async () => {
    const world = deletionSandbox();
    world.hooks.push((url, options) => {
      if (options.method === "DELETE") world.drained.api.service.etag = '"svc-raced"';
    });
    const { deleted } = await remove(world, "api");
    assert.equal(deleted, false);
    assert.ok(world.resources.has(serviceName(world.desired, "api")));
  });

  test("a misidentified or failed operation is never trusted", async () => {
    const otherName = (world) => serviceName(world.desired, "tasks-worker");
    for (const [label, operation] of [
      ["no name", (world, role) => { const { name, ...rest } = pendingOperation(world, world.desired, role); return rest; }],
      ["other project", (world, role) => pendingOperation(world, world.desired, role, { name: operationName("op-1", "deskohub-workspace-production") })],
      ["other region", (world, role) => pendingOperation(world, world.desired, role, { name: operationName().replace("europe-west1", "us-central1") })],
      ["nested name", (world, role) => pendingOperation(world, world.desired, role, { name: `${operationName()}/x` })],
      ["no metadata", (world, role) => pendingOperation(world, world.desired, role, { metadata: undefined })],
      ["other metadata type", (world, role) => pendingOperation(world, world.desired, role, {
        metadata: { ...pendingOperation(world, world.desired, role).metadata, "@type": "type.googleapis.com/google.cloud.run.v2.Revision" },
      })],
      ["sibling service", (world, role) => pendingOperation(world, world.desired, role, {
        metadata: { "@type": serviceType, name: otherName(world) },
      })],
      ["short service name", (world, role) => pendingOperation(world, world.desired, role, {
        metadata: { "@type": serviceType, name: world.desired.resources.services[role] },
      })],
      ["other uid", (world, role) => pendingOperation(world, world.desired, role, {
        metadata: { ...pendingOperation(world, world.desired, role).metadata, uid: "00000000-0000-4000-8000-000000000000" },
      })],
      ["error", (world, role) => doneOperation(world, world.desired, role, { error: { code: 9, message: "x" } })],
      ["error while pending", (world, role) => pendingOperation(world, world.desired, role, { error: { code: 2 } })],
      ["done without response", (world, role) => doneOperation(world, world.desired, role, { response: undefined })],
      ["done with other response", (world, role) => doneOperation(world, world.desired, role, {
        response: { "@type": "type.googleapis.com/google.protobuf.Empty" },
      })],
      ["pending with response", (world, role) => pendingOperation(world, world.desired, role, {
        response: doneOperation(world, world.desired, role).response,
      })],
      ["text done", (world, role) => pendingOperation(world, world.desired, role, { done: "true" })],
      ["extra key", (world, role) => doneOperation(world, world.desired, role, { warning: "x" })],
    ]) {
      // In the DELETE answer itself: no poll or readback.
      const world = deletionSandbox();
      world.deleteResponse = (role) => Response.json(structuredClone(operation(world, role)));
      assert.equal((await remove(world, "api")).deleted, false, `delete ${label}`);
      assert.deepEqual(methods(world).slice(6), ["DELETE"], label);
      // In a later poll: no further poll or readback.
      const polled = deletionSandbox();
      polled.polls.length = 0;
      polled.polls.push((role) => Response.json(structuredClone(operation(polled, role))), () => {
        throw new Error("polled again");
      });
      assert.equal((await remove(polled, "api")).deleted, false, `poll ${label}`);
      assert.deepEqual(methods(polled).slice(6), ["DELETE", "GET"], label);
    }
  });

  test("a poll that fails, moves to another operation or errors is final", async () => {
    for (const poll of [
      () => Response.json({ error: { code: 500, status: "INTERNAL" } }, { status: 500 }),
      () => Response.json({ error: { code: 404, status: "NOT_FOUND" } }, { status: 404 }),
      () => new Response(null, { status: 307, headers: { location: "https://example.invalid/" } }),
      () => new Response("{", { status: 200 }),
      (world, role) => Response.json(doneOperation(world, world.desired, role, { name: operationName("op-other") })),
      () => { throw new Error(`network ${accessToken}`); },
    ]) {
      const world = deletionSandbox();
      world.polls.length = 0;
      world.polls.push((role) => poll(world, role));
      const { deleted } = await remove(world, "api");
      assert.equal(deleted, false);
      assert.deepEqual(methods(world).slice(6), ["DELETE", "GET"]);
    }
  });

  test("only Google's own NOT_FOUND confirms the service is gone", async () => {
    for (const readback of [
      (world, role) => { world.resources.set(serviceName(world.desired, role), structuredClone(world.drained[role].service)); },
      (world, role) => {
        world.resources.set(serviceName(world.desired, role), { ...world.drained[role].service, deleteTime: "2026-12-16T00:00:00Z" });
      },
      (world) => { world.hooks.push((url, options) => { if (options.method === "GET" && !url.pathname.includes("/operations/")) throw new Error("x"); }); },
      (world) => {
        world.override = (url) => url.pathname.includes("/operations/")
          ? undefined
          : Response.json({ error: { code: 404, message: "gone" } }, { status: 404 });
      },
      (world) => {
        world.override = (url) => url.pathname.includes("/operations/")
          ? undefined
          : Response.json({ error: { code: 403, status: "PERMISSION_DENIED" } }, { status: 403 });
      },
    ]) {
      const world = deletionSandbox();
      const role = "scheduler-worker";
      world.polls.length = 0;
      world.polls.push((each) => { readback(world, each); return Response.json(doneOperation(world, world.desired, each)); });
      const evidence = await readDrainedPreviewService(readerOptions(world, role));
      const deleted = await deleteDrainedPreviewService(readerOptions(world, role, {
        service: evidence, authorize: () => true, wait: async () => {},
      }));
      assert.equal(deleted, false);
    }
  });

  test("never throws and never returns a provider detail", async () => {
    const world = deletionSandbox();
    world.deleteResponse = () => { throw new Error(`leak ${accessToken} https://run.googleapis.com/v2/x`); };
    const result = await remove(world, "api");
    assert.equal(result.deleted, false);
    const poisoned = deletionSandbox();
    const evidence = await readDrainedPreviewService(readerOptions(poisoned, "api"));
    const options = readerOptions(poisoned, "api", { service: evidence, authorize: () => true });
    Object.defineProperty(options, "wait", { enumerable: true, get() { throw new Error("getter"); } });
    assert.equal(await deleteDrainedPreviewService(options), false);
  });
});
