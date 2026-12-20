import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  deleteChangedPreviewService, deleteDrainedPreviewService, deletionPollBudget, drainedServiceKeys,
  readChangedPreviewService, readDrainedPreviewService,
} from "./service-deletion.mjs";
import {
  accessToken, changedOptions, changedSandbox, desiredFor, doneOperation, headOf, isList, parent, pendingOperation,
  removalOrder, revisionAt, roles, serviceName, serviceType, sha,
} from "./changed-service-deletion.test-utils.mjs";
import { deletionSandbox, readerOptions } from "./service-deletion.test-utils.mjs";

const generations = [
  ["second", [headOf("1")]],
  ["third", [headOf("1"), headOf("2")]],
];

/** Reads the role's evidence, then deletes it with `authorize` and no pauses. */
const remove = async (world, role, { authorize = () => true, service, ...extra } = {}) => {
  const evidence = service === undefined ? await readChangedPreviewService(changedOptions(world, role)) : service;
  world.calls.length = 0;
  const waits = [];
  const deleted = await deleteChangedPreviewService(changedOptions(world, role, {
    service: evidence, authorize, wait: async (ms) => { waits.push(ms); }, ...extra,
  }));
  return { deleted, evidence, waits };
};

const deletes = (world) => world.calls.filter(({ options }) => options.method === "DELETE");
const listedAfterDelete = (world) => {
  const index = world.calls.findIndex(({ options }) => options.method === "DELETE");
  return index >= 0 ? world.calls.slice(index + 1).filter(isList).length : 0;
};
const envOf = (revision, name) => revision.containers[0].env.find((item) => item.name === name);
const retire = async (world, roles) => {
  for (const role of roles) assert.equal((await remove(world, role)).deleted, true, role);
};

describe("readChangedPreviewService", () => {
  for (const [label, history] of generations) {
    test(`reports the exact evidence of each role at the ${label} generation`, async () => {
      const world = changedSandbox({ history });
      const { incoming } = world;
      for (const [index, role] of removalOrder.entries()) {
        world.calls.length = 0;
        const evidence = await readChangedPreviewService(changedOptions(world, role));
        const { service } = world.drained[role];
        assert.equal(service.generation, String(history.length + 1));
        assert.deepEqual(evidence, {
          uid: service.uid,
          etag: service.etag,
          createTime: service.createTime,
          policyEtag: "BwYh3Q5rM9E=",
          commitSha: incoming.head_sha,
          imageDigest: incoming.image_digest,
          deploymentId: incoming.deployment_id,
          branchId: incoming.database_branch_id,
          databaseEndpoint: incoming.writer_endpoint,
          callbackOriginDigest: role === "tasks-worker" ? incoming.callback_origin_digest : null,
        });
        assert.deepEqual(Object.keys(evidence), drainedServiceKeys);
        assert.ok(world.calls.every(({ options }) => options.method === "GET" && options.redirect === "error"));
        // Remove it as retirement would, so the next role is the first left.
        assert.equal((await remove(world, role, { service: evidence })).deleted, true, `${role} ${index}`);
      }
    });
  }

  test("only the first role left in the removal order reads", async () => {
    const world = changedSandbox();
    for (const role of ["scheduler-worker", "api"]) {
      assert.equal(await readChangedPreviewService(changedOptions(world, role)), undefined, role);
    }
    await retire(world, ["tasks-worker"]);
    assert.equal(await readChangedPreviewService(changedOptions(world, "api")), undefined);
    assert.ok(await readChangedPreviewService(changedOptions(world, "scheduler-worker")));
  });

  test("refuses an invalid history before any request", async () => {
    const world = changedSandbox();
    const [first, second] = world.history;
    const sparse = [first];
    sparse[2] = second;
    const guarded = [first];
    Object.defineProperty(guarded, "1", { enumerable: true, get() { throw new Error("never read"); } });
    for (const history of [
      undefined, null, [], "history", { 0: first, length: 1 }, sparse, guarded,
      [first, { ...second, extra: "x" }],
      [first, { ...second, head_sha: "z".repeat(40) }],
      [first, { ...second, deployment_id: first.deployment_id }],
      [first, { ...second, database_branch_id: "br-other-branch" }],
      [first, { ...second, writer_endpoint: "f".repeat(64) }],
      [first, first],
      // The incoming head itself, or its revision tag, is never earlier.
      [first, headOf("3")],
      [first, { ...second, head_sha: `${sha("3").slice(0, 16)}${"2".repeat(24)}` }],
      Array.from({ length: 1000 }, (_, index) => headOf(String(index % 10))),
    ]) {
      const options = changedOptions(world, "tasks-worker", { history });
      assert.equal(await readChangedPreviewService(options), undefined);
    }
    for (const options of [
      readerOptions(world, "tasks-worker"),
      { ...changedOptions(world, "tasks-worker"), extra: true },
      changedOptions(world, "worker"),
      { ...changedOptions(world, "tasks-worker"), accessToken: "bad token" },
    ]) {
      assert.equal(await readChangedPreviewService(options), undefined);
    }
    assert.equal(world.calls.length, 0);
  });

  test("refuses a stale or misreported generation", async () => {
    for (const change of [
      ({ service }) => { service.generation = "2"; service.observedGeneration = "2"; },
      ({ service }) => { service.generation = "4"; service.observedGeneration = "4"; },
      ({ service }) => { service.observedGeneration = 3; },
      ({ service }) => { service.observedGeneration = "2"; },
      ({ service }) => { service.generation = 3; },
    ]) {
      const world = changedSandbox();
      change(world.drained["tasks-worker"]);
      assert.equal(await readChangedPreviewService(changedOptions(world, "tasks-worker")), undefined);
    }
  });

  test("a history one head short or long is refused", async () => {
    const world = changedSandbox();
    for (const history of [[world.history[1]], [world.history[0]], [headOf("0"), ...world.history]]) {
      assert.equal(await readChangedPreviewService(changedOptions(world, "tasks-worker", { history })), undefined);
    }
  });

  test("refuses another deployment, branch or writer than the history's", async () => {
    for (const [label, change] of [
      ["earlier deployment", (world, { revision }) => {
        envOf(revision, "WORKSPACE_PREVIEW_DEPLOYMENT_ID").value = world.history[0].deployment_id;
      }],
      ["other branch", (world, { revision }) => {
        envOf(revision, "WORKSPACE_PREVIEW_NEON_BRANCH_ID").value = "br-other-branch";
      }],
      ["other writer", (world, { revision }) => {
        envOf(revision, "WORKSPACE_PREVIEW_DATABASE_ENDPOINT").value = "f".repeat(64);
      }],
      ["other head", (world, { revision }) => {
        envOf(revision, "WORKSPACE_PREVIEW_COMMIT_SHA").value = world.history[1].head_sha;
      }],
      ["second database secret version", (world, { revision }) => {
        envOf(revision, "DATABASE_URL").valueSource.secretKeyRef.version = "2";
      }],
    ]) {
      const world = changedSandbox();
      change(world, world.drained["tasks-worker"]);
      assert.equal(await readChangedPreviewService(changedOptions(world, "tasks-worker")), undefined, label);
    }
  });

  test("requires both requested and served traffic only on the desired tag", async () => {
    const earlierTag = `c-${headOf("2").head_sha.slice(0, 16)}`;
    for (const [label, change] of [
      ["no requested traffic", ({ service }) => { delete service.traffic; }],
      ["latest requested", ({ service }) => {
        service.traffic = [{ type: "TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST", percent: 100 }];
      }],
      ["requested split", ({ service }) => {
        service.traffic[0].percent = 90;
        service.traffic.push({ ...service.traffic[0], percent: 10, tag: earlierTag, revision: service.traffic[0].revision.replace(/c-.*/, earlierTag) });
      }],
      ["requested untagged", ({ service }) => { delete service.traffic[0].tag; }],
      ["requested earlier tag", ({ service }) => { service.traffic[0].tag = earlierTag; }],
      ["requested earlier revision", ({ service }) => {
        service.traffic[0].revision = service.traffic[0].revision.replace(/c-.*/, earlierTag);
      }],
      ["requested extra zero route", ({ service }) => {
        service.traffic.push({ type: "TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION", revision: service.traffic[0].revision.replace(/c-.*/, earlierTag), percent: 0, tag: earlierTag });
      }],
      ["served second tag", ({ service }) => {
        const [status] = service.trafficStatuses;
        service.trafficStatuses.push({ ...status, percent: 0, tag: earlierTag, revision: status.revision.replace(/c-.*/, earlierTag) });
      }],
      ["served without percent", ({ service }) => { service.trafficStatuses = [{ ...service.trafficStatuses[0], percent: undefined }]; }],
    ]) {
      const world = changedSandbox();
      change(world.drained["tasks-worker"]);
      assert.equal(await readChangedPreviewService(changedOptions(world, "tasks-worker")), undefined, label);
    }
  });

  test("accepts revisions named by their full path in both traffic lists", async () => {
    const world = changedSandbox();
    const { service } = world.drained["tasks-worker"];
    for (const routes of [service.traffic, service.trafficStatuses]) {
      routes[0].revision = `${service.name}/revisions/${routes[0].revision}`;
    }
    assert.ok(await readChangedPreviewService(changedOptions(world, "tasks-worker")));
  });

  test("refuses old, unexpected or rebound historical revisions in the region", async () => {
    const pr = 17;
    for (const [label, change] of [
      ["older head's revision", (world) => {
        const revision = revisionAt(pr, "api", headOf("0"));
        world.resources.set(revision.name, revision);
      }],
      ["listed unknown revision", (world) => {
        const revision = revisionAt(pr, "scheduler-worker", headOf("9"));
        world.extra.revisions.push({ name: revision.name, labels: revision.labels });
      }],
      ["revision claiming the PR", (world) => {
        const { labels } = world.drained.api.revision;
        world.extra.revisions.push({ name: `${parent}/services/other/revisions/other-c-${"0".repeat(16)}`, labels });
      }],
      ["service claiming the PR", (world) => {
        world.extra.services.push({ name: `${parent}/services/other`, labels: world.drained.api.service.labels });
      }],
      ["missing retained revision", (world) => {
        world.resources.delete(world.drained.api.retained[0].name);
      }],
      ["retained revision rebound", (world) => {
        envOf(world.drained["scheduler-worker"].retained[1], "WORKSPACE_PREVIEW_DEPLOYMENT_ID").value = "dpl_other";
      }],
      ["retained revision deleting", (world) => {
        world.drained["tasks-worker"].retained[0].deleteTime = "2026-12-16T00:00:00Z";
      }],
    ]) {
      const world = changedSandbox();
      change(world);
      assert.equal(await readChangedPreviewService(changedOptions(world, "tasks-worker")), undefined, label);
    }
  });

  test("leaves the single-head path unchanged in both directions", async () => {
    const changed = changedSandbox();
    const first = deletionSandbox();
    // The drained reader still refuses any later generation.
    assert.equal(await readDrainedPreviewService(readerOptions(changed, "tasks-worker")), undefined);
    assert.ok(await readDrainedPreviewService(readerOptions(first, "tasks-worker")));
    // The changed reader refuses a first deployment, whatever history it is told.
    for (const history of [[headOf("1")], [headOf("1"), headOf("2")]]) {
      assert.equal(await readChangedPreviewService({ ...readerOptions(first, "tasks-worker"), history }), undefined);
    }
  });
});

describe("deleteChangedPreviewService", () => {
  for (const [label, history] of generations) {
    test(`retires the services one by one at the ${label} generation`, async () => {
      const world = changedSandbox({ history });
      for (const role of removalOrder) {
        const order = [];
        const { deleted, evidence, waits } = await remove(world, role, {
          authorize: () => { order.push(world.calls.length); return true; },
        });
        assert.equal(deleted, true, role);
        assert.equal(order.length, 1);
        const [del] = deletes(world);
        assert.equal(deletes(world).length, 1);
        const url = new URL(del.url);
        assert.equal(url.pathname, `/v2/${serviceName(world.desired, role)}`);
        assert.deepEqual([...url.searchParams], [["etag", evidence.etag]]);
        assert.equal(del.options.redirect, "error");
        assert.deepEqual(waits, [deletionPollBudget.intervalMs]);
        // The surviving region is listed before and after the decision, and again after the delete.
        assert.ok(world.calls.slice(0, order[0]).some(isList));
        assert.ok(world.calls.slice(order[0], world.calls.indexOf(del)).some(isList));
        assert.ok(listedAfterDelete(world) > 0);
        assert.ok(world.calls.every(({ options }) => ["GET", "DELETE"].includes(options.method)));
      }
      assert.equal([...world.resources.keys()].length, 0);
    });
  }

  test("refuses to delete out of removal order without a decision", async () => {
    const world = changedSandbox();
    const evidence = await readChangedPreviewService(changedOptions(world, "tasks-worker"));
    for (const role of ["scheduler-worker", "api"]) {
      // The role's own evidence, as it would read with no sibling before it.
      const { service } = world.drained[role];
      const own = { ...evidence, uid: service.uid, etag: service.etag, createTime: service.createTime };
      let asked = false;
      const { deleted } = await remove(world, role, { service: own, authorize: () => { asked = true; return true; } });
      assert.equal(deleted, false);
      assert.equal(asked, false);
      assert.equal(deletes(world).length, 0);
    }
  });

  test("refuses invalid input without any request or decision", async () => {
    const world = changedSandbox();
    const evidence = await readChangedPreviewService(changedOptions(world, "tasks-worker"));
    world.calls.length = 0;
    let asked = 0;
    const authorize = () => { asked += 1; return true; };
    const base = changedOptions(world, "tasks-worker", { service: evidence, authorize });
    const { history, ...noHistory } = base;
    for (const options of [
      undefined, null, "tasks-worker", noHistory,
      { ...base, history: [] },
      { ...base, history: [history[0], history[0]] },
      { ...base, history: [...history, headOf("3")] },
      { ...base, extra: true },
      { ...base, service: undefined },
      { ...base, service: { ...evidence, extra: "x" } },
      { ...base, authorize: true },
      { ...base, wait: undefined },
      { ...base, role: "worker" },
      { ...base, request: null },
    ]) {
      assert.equal(await deleteChangedPreviewService(options), false);
    }
    assert.equal(world.calls.length, 0);
    assert.equal(asked, 0);
  });

  test("stale, sibling or foreign evidence never reaches a decision or a DELETE", async () => {
    const world = changedSandbox();
    const evidence = await readChangedPreviewService(changedOptions(world, "tasks-worker"));
    // A same-head sibling, read as a first deployment would be, shares commit, image and deployment.
    const sibling = { ...evidence, uid: world.drained.api.service.uid, etag: world.drained.api.service.etag };
    const second = changedSandbox({ history: [headOf("2")] });
    const other = changedSandbox({ pr: 18 });
    const stale = [
      sibling,
      await readChangedPreviewService(changedOptions(second, "tasks-worker")),
      await readChangedPreviewService(changedOptions(other, "tasks-worker")),
      { ...evidence, etag: '"svc-b2-2"' },
      ...drainedServiceKeys.map((key) => ({ ...evidence, [key]: `${evidence[key]}x` })),
    ];
    for (const service of stale) {
      assert.ok(service);
      let asked = false;
      const { deleted } = await remove(world, "tasks-worker", { service, authorize: () => { asked = true; return true; } });
      assert.equal(deleted, false);
      assert.equal(asked, false);
      assert.equal(deletes(world).length, 0);
    }
    assert.equal((await remove(world, "tasks-worker", { service: evidence })).deleted, true);
  });

  test("only an explicit true authorizes the DELETE", async () => {
    for (const authorize of [() => false, () => "true", async () => 1, () => { throw new Error("refused"); }]) {
      const world = changedSandbox();
      const { deleted } = await remove(world, "tasks-worker", { authorize });
      assert.equal(deleted, false);
      assert.equal(deletes(world).length, 0);
    }
  });

  test("any drift of the service or the surviving region while deciding blocks the DELETE", async () => {
    for (const [label, change] of [
      ["service etag", (world) => { world.drained["tasks-worker"].service.etag = '"svc-moved"'; }],
      ["generation", (world) => {
        Object.assign(world.drained["tasks-worker"].service, { generation: "4", observedGeneration: "4" });
      }],
      ["requested traffic", (world) => { world.drained["tasks-worker"].service.traffic[0].percent = 99; }],
      ["revision etag", (world) => { world.drained["tasks-worker"].revision.etag = '"rev-moved"'; }],
      ["policy etag", (world) => { world.drained["tasks-worker"].policy.etag = "BwYh3Q4qL8E="; }],
      ["sibling retained revision gone", (world) => { world.resources.delete(world.drained.api.retained[1].name); }],
      ["older revision appears", (world) => {
        const revision = revisionAt(17, "scheduler-worker", headOf("0"));
        world.resources.set(revision.name, revision);
      }],
      ["sibling service gone", (world) => { world.resources.delete(world.drained["scheduler-worker"].service.name); }],
    ]) {
      const world = changedSandbox();
      const { deleted } = await remove(world, "tasks-worker", {
        authorize: () => { change(world); return true; },
      });
      assert.equal(deleted, false, label);
      assert.equal(deletes(world).length, 0, label);
    }
  });

  test("late drift of a subsequent service after a confirmed delete is reported without a retry", async () => {
    for (const [label, change] of [
      ["retained revision vanishes", (world) => { world.resources.delete(world.drained.api.retained[0].name); }],
      ["unexpected revision", (world) => {
        const revision = revisionAt(17, "api", headOf("0"));
        world.resources.set(revision.name, revision);
      }],
      ["retained revision rebound", (world) => {
        envOf(world.drained["scheduler-worker"].retained[0], "WORKSPACE_PREVIEW_COMMIT_SHA").value = sha("4");
      }],
      ["subsequent service gone", (world) => { world.resources.delete(world.drained.api.service.name); }],
    ]) {
      const world = changedSandbox();
      world.settled = undefined;
      world.polls.push((role) => { change(world); return Response.json(doneOperation(world, world.desired, role)); });
      const { deleted } = await remove(world, "tasks-worker");
      assert.equal(deleted, false, label);
      assert.equal(deletes(world).length, 1, label);
      assert.ok(!world.resources.has(world.drained["tasks-worker"].service.name), label);
      assert.ok(listedAfterDelete(world) > 0, label);
    }
  });

  test("the last service's delete requires that nothing of the PR is left", async () => {
    const world = changedSandbox();
    await retire(world, ["tasks-worker", "scheduler-worker"]);
    world.settled = undefined;
    world.polls.push((role) => {
      world.extra.revisions.push({ name: world.drained.api.retained[0].name, labels: world.drained.api.retained[0].labels });
      return Response.json(doneOperation(world, world.desired, role));
    });
    const { deleted } = await remove(world, "api");
    assert.equal(deleted, false);
    assert.equal(deletes(world).length, 1);
  });

  test("a conflicting or lost reply is final", async () => {
    for (const [label, response] of [
      ["conflict", () => Response.json({ error: { code: 409, status: "ABORTED" } }, { status: 409 })],
      ["internal", () => Response.json({ error: { code: 500, status: "INTERNAL" } }, { status: 500 })],
      ["lost", () => { throw new Error(`network ${accessToken}`); }],
      ["unreadable", () => new Response("not json", { status: 200 })],
      ["sibling operation", (world, role) => Response.json(pendingOperation(world, world.desired, role, {
        metadata: { "@type": serviceType, name: serviceName(world.desired, "api") },
      }))],
    ]) {
      const world = changedSandbox();
      world.deleteResponse = (role) => response(world, role);
      const { deleted } = await remove(world, "tasks-worker");
      assert.equal(deleted, false, label);
      assert.equal(deletes(world).length, 1, label);
      assert.ok(world.calls.at(-1).options.method === "DELETE", label);
    }
  });

  test("an etag that moves as the DELETE is sent conflicts", async () => {
    const world = changedSandbox();
    world.hooks.push((url, options) => {
      if (options.method === "DELETE") world.drained["tasks-worker"].service.etag = '"svc-raced"';
    });
    const { deleted } = await remove(world, "tasks-worker");
    assert.equal(deleted, false);
    assert.equal(deletes(world).length, 1);
    assert.ok(world.resources.has(world.drained["tasks-worker"].service.name));
  });

  test("a lost poll or a service still found is final", async () => {
    for (const poll of [
      () => { throw new Error("lost"); },
      (world, role) => {
        world.resources.set(world.drained[role].service.name, structuredClone(world.drained[role].service));
        return Response.json(doneOperation(world, world.desired, role));
      },
    ]) {
      const world = changedSandbox();
      world.settled = undefined;
      world.polls.push((role) => poll(world, role));
      const { deleted } = await remove(world, "tasks-worker");
      assert.equal(deleted, false);
      assert.equal(deletes(world).length, 1);
      assert.equal(listedAfterDelete(world), 0);
    }
  });

  test("the drained delete still refuses a changed service, and the changed delete a first one", async () => {
    const changed = changedSandbox();
    const evidence = await readChangedPreviewService(changedOptions(changed, "tasks-worker"));
    changed.calls.length = 0;
    assert.equal(await deleteDrainedPreviewService(readerOptions(changed, "tasks-worker", {
      service: evidence, authorize: () => true, wait: async () => {},
    })), false);
    assert.equal(deletes(changed).length, 0);
    const first = deletionSandbox(desiredFor(17, sha("3")));
    const firstEvidence = await readDrainedPreviewService(readerOptions(first, "tasks-worker"));
    assert.ok(firstEvidence);
    assert.equal(await deleteChangedPreviewService({
      ...readerOptions(first, "tasks-worker"), history: [headOf("1")], service: firstEvidence, authorize: () => true,
      wait: async () => {},
    }), false);
    assert.equal(first.calls.filter(({ options }) => options.method === "DELETE").length, 0);
    assert.ok(roles.every((role) => first.resources.has(serviceName(first.desired, role))));
  });
});
