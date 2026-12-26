import assert from "node:assert/strict";
import { test } from "node:test";
import { digest, encode, json } from "./drain-receipt.test-utils.mjs";
import { afterRetirementStep, installedRetirementProgress, retirementProgress, retiringRecordState } from "./retirement-history.mjs";
import {
  fixture, installedSteps, ordinarySteps, phases, recordSteps,
} from "./retirement-history.test-utils.mjs";

const installed = { sequence: installedSteps };
const recordIndex = (stepId) => installedSteps.indexOf(stepId);

/** The record state expected after the first `n` installed steps. */
const expectedState = (n) => {
  const done = installedSteps.slice(0, n);
  const environment = done.filter((id) => !recordSteps.includes(id));
  const phase = !done.includes("record-frontend") ? "frontend" :
    !done.includes("record-services") ? "services" : !done.includes("record-container") ? "empty" : null;
  return { afterStep: environment.at(-1) ?? null, phase };
};

test("the installed sequence retires the frontend record first and the service and container records after the API service", () => {
  assert.deepEqual(installedSteps, [
    "record-frontend", "tasks-worker-invoker", "scheduler-worker-invoker", "tasks-worker-service",
    "scheduler-worker-service", "api-service", "record-services", "record-container", "database-access",
    "database-secret", "settings-access", "settings-secret", "tasks-invocation", "api-account", "worker-account", "tasks-invoker-account",
    "scheduler-invoker-account", "frontend-invoker-account", "image-repository",
  ]);
  assert.deepEqual(installedSteps.filter((id) => !recordSteps.includes(id)), ordinarySteps);
});

for (let n = 0; n <= installedSteps.length; n++) {
  test(`requires a continuous, read-only installed history after ${installedSteps[n - 1] ?? "the last queue"}`, async () => {
    const { w, readInstalled, completed, previous } = fixture(n, installed);
    const progress = await readInstalled();
    assert.deepEqual(progress, {
      completed, previous, afterStep: installedSteps[n - 1] ?? null, next: installedSteps[n],
    });
    assert.ok(w.calls.every(({ init }) => init.method === "GET"));
    const state = retiringRecordState(progress);
    assert.deepEqual(state, expectedState(n));
    assert.ok(Object.isFrozen(state));
    const after = afterRetirementStep(progress);
    assert.deepEqual(after, n < installedSteps.length ? expectedState(n + 1) : undefined);
  });
}

test("the record state names the last environment step and the records still installed", () => {
  const table = [
    [0, null, "frontend"], [1, null, "services"], [2, "tasks-worker-invoker", "services"],
    [6, "api-service", "services"], [7, "api-service", "empty"], [8, "api-service", null],
    [9, "database-access", null], [installedSteps.length, "image-repository", null],
  ];
  for (const [n, afterStep, phase] of table) assert.deepEqual(expectedState(n), { afterStep, phase }, String(n));
});

test("a pending installed intent blocks a fresh read and is accepted only as the current run's exact write", async () => {
  for (let n = 0; n < installedSteps.length; n++) {
    const { intent, read, readInstalled, completed, previous } = fixture(n, { ...installed, pending: true });
    const expected = { completed, previous, afterStep: installedSteps[n - 1] ?? null, next: installedSteps[n] };
    assert.equal(await readInstalled(), undefined, String(n));
    assert.deepEqual(await readInstalled(intent), expected, String(n));
    assert.deepEqual(retiringRecordState(expected), expectedState(n));
    assert.equal(await readInstalled({ ...intent, generation: "244" }), undefined);
    assert.equal(await readInstalled({ ...intent, createdAt: "2026-09-10T08:03:00.000Z" }), undefined);
    assert.equal(await readInstalled({ ...intent, entry: { ...intent.entry, marker_digest: digest("9") } }), undefined);
    assert.equal(await fixture(n, installed).readInstalled(intent), undefined);
    assert.equal(await fixture(n + 1, installed).readInstalled(intent), undefined);
    assert.equal(await read(), undefined);
    assert.equal(await read(intent), undefined);
  }
});

test("the installed path never accepts ordinary history, complete, partial or pending", async () => {
  for (let n = 0; n <= ordinarySteps.length; n++) {
    for (const pending of n < ordinarySteps.length ? [false, true] : [false]) {
      if (n === 0 && !pending) continue;
      const { read, readInstalled, intent } = fixture(n, { pending });
      const expected = pending ? intent : undefined;
      assert.ok(await read(expected), `${n} ${pending}`);
      assert.equal(await readInstalled(), undefined, `${n} ${pending}`);
      assert.equal(await readInstalled(expected), undefined, `${n} ${pending}`);
    }
  }
});

test("the ordinary path never accepts installed history, complete, partial or pending", async () => {
  for (let n = 0; n <= installedSteps.length; n++) {
    for (const pending of n < installedSteps.length ? [false, true] : [false]) {
      if (n === 0 && !pending) continue;
      const { read, readInstalled, intent } = fixture(n, { ...installed, pending });
      const expected = pending ? intent : undefined;
      assert.ok(await readInstalled(expected), `${n} ${pending}`);
      assert.equal(await read(), undefined, `${n} ${pending}`);
      assert.equal(await read(expected), undefined, `${n} ${pending}`);
    }
  }
});

test("before any intent both paths start fresh, each from its own first step", async () => {
  const { read, readInstalled, queues } = fixture(0);
  const ordinary = await read();
  const fresh = await readInstalled();
  assert.deepEqual(ordinary, { completed: [], previous: queues.previous, afterStep: null, next: "tasks-worker-invoker" });
  assert.deepEqual(fresh, { completed: [], previous: queues.previous, afterStep: null, next: "record-frontend" });
  assert.equal(retiringRecordState(ordinary), undefined);
  assert.deepEqual(retiringRecordState(fresh), { afterStep: null, phase: "frontend" });
});

test("any other order of the record steps is refused by both paths", async () => {
  const without = (id) => installedSteps.filter((step) => step !== id);
  const insert = (steps, index, id) => [...steps.slice(0, index), id, ...steps.slice(index)];
  const sequences = [
    insert(without("record-frontend"), 1, "record-frontend"),
    insert(without("record-services"), recordIndex("api-service"), "record-services"),
    insert(without("record-services"), recordIndex("record-container"), "record-services"),
    insert(without("record-container"), recordIndex("database-access"), "record-container"),
    insert(without("record-container"), recordIndex("record-services"), "record-container"),
    [...ordinarySteps, ...recordSteps],
    [...recordSteps, ...ordinarySteps],
    without("record-frontend"),
    without("record-services"),
    without("record-container"),
  ];
  for (const sequence of sequences) {
    const diverges = sequence.findIndex((id, index) => id !== installedSteps[index]);
    assert.ok(diverges >= 0);
    for (let n = diverges + 1; n <= sequence.length; n++) {
      const { read, readInstalled } = fixture(n, { sequence });
      assert.equal(await readInstalled(), undefined, `${sequence.join()} ${n}`);
      const ordinaryPrefix = sequence.slice(0, n).every((id, index) => id === ordinarySteps[index]);
      if (ordinaryPrefix) assert.ok(await read(), `${sequence.join()} ${n}`);
      else assert.equal(await read(), undefined, `${sequence.join()} ${n}`);
    }
    const { readInstalled, intent } = fixture(diverges, { sequence, pending: true });
    assert.equal(await readInstalled(intent), undefined, `${sequence.join()} pending`);
  }
});

test("each record step links to its predecessor and keeps the first step's drain, build, writer and image", async () => {
  const { readInstalled, stored, completed } = fixture(installedSteps.length, installed);
  assert.ok(await readInstalled());
  const updates = [
    { previous_generation: "411" }, { drain_generation: "411" }, { build_generation: "411" },
    { approval_digest: digest("8") }, { before_digest: digest("b") }, { writer_endpoint: digest("5") },
    { callback_origin_digest: digest("5") }, { image_digest: `sha256:${digest("8")}` }, { workflow_id: "42" },
    { closed_at: "2026-09-10T08:02:59Z" },
  ];
  for (const index of [...recordSteps.map(recordIndex), recordIndex("database-access"), recordIndex("tasks-worker-invoker")]) {
    for (const update of updates) {
      for (const phase of phases) stored(index, phase).live.bytes = encode({ ...completed[index][phase].entry, ...update });
      assert.equal(await readInstalled(), undefined, `${installedSteps[index]} ${Object.keys(update)[0]}`);
    }
    for (const phase of phases) stored(index, phase).live.bytes = encode(completed[index][phase].entry);
    for (const update of [{ after_digest: digest("9") }, { intent_generation: "421" }, { run_id: "42" }]) {
      stored(index, "completion").live.bytes = encode({ ...completed[index].completion.entry, ...update });
      assert.equal(await readInstalled(), undefined, `${installedSteps[index]} ${Object.keys(update)[0]}`);
    }
    stored(index, "completion").live.bytes = encode(completed[index].completion.entry);
  }
  assert.ok(await readInstalled());
});

test("a removed, replaced, soft-deleted or malformed record anywhere in the installed history blocks progress", async () => {
  const n = recordIndex("database-access") + 1;
  const { readInstalled, stored } = fixture(n, installed);
  assert.ok(await readInstalled());
  const tampers = [
    (row) => { row.live = undefined; },
    (row) => { row.softDeleted.push("99"); },
    (row) => { row.noncurrent.push({ generation: "98", bytes: encode({}) }); },
    (row) => { row.live = { ...row.live, bytes: new Uint8Array([0x7b]) }; },
    (row) => { row.live = { ...row.live, bytes: encode({}) }; },
  ];
  for (let index = 0; index < n; index++) {
    for (const phase of phases) {
      const row = stored(index, phase);
      const original = { live: row.live, noncurrent: [...row.noncurrent], softDeleted: [...row.softDeleted] };
      for (const [kind, tamper] of tampers.entries()) {
        tamper(row);
        assert.equal(await readInstalled(), undefined, `${installedSteps[index]} ${phase} ${kind}`);
        Object.assign(row, { live: original.live, noncurrent: [...original.noncurrent], softDeleted: [...original.softDeleted] });
      }
    }
  }
  assert.ok(await readInstalled());
  // A later record step key holding anything at all is never unused.
  const early = fixture(1, installed);
  assert.ok(await early.readInstalled());
  for (const stepId of ["record-services", "record-container"]) {
    for (const phase of phases) {
      const row = early.storedStep(stepId, phase);
      for (const occupy of [
        () => early.w.write(early.keyOf(stepId, phase), encode({})),
        () => { row.softDeleted.push("31"); },
        () => { row.noncurrent.push({ generation: "32", bytes: encode({}) }); },
      ]) {
        occupy();
        assert.equal(await early.readInstalled(), undefined, `${stepId} ${phase}`);
        Object.assign(row, { live: undefined, noncurrent: [], softDeleted: [] });
      }
    }
  }
  assert.ok(await early.readInstalled());
});

test("an unconfirmed record write or an unreadable later record step is never progress", async () => {
  for (const stepId of recordSteps) {
    const index = recordIndex(stepId);
    const { readInstalled, intent, hooks, storedStep } = fixture(index, { ...installed, pending: true });
    // An intent the bucket kept but this invocation did not confirm blocks a fresh read.
    assert.equal(await readInstalled(), undefined, stepId);
    assert.ok(await readInstalled(intent));
    for (const flag of ["versions", "softDeleted"]) {
      hooks.list = (listed, { url }) =>
        listed === flag && url.searchParams.get("prefix").includes(`/${stepId}/completion`) ? json(503, {}) : undefined;
      assert.equal(await readInstalled(intent), undefined, `${stepId} ${flag}`);
    }
    delete hooks.list;
    hooks.media = (_call, entry) => (entry === storedStep(stepId, "intent") ? json(500, {}) : undefined);
    assert.equal(await readInstalled(intent), undefined, `${stepId} media`);
    delete hooks.media;
    // A completion stored without the run's confirmation still has to match exactly.
    storedStep(stepId, "completion").softDeleted.push("77");
    assert.equal(await readInstalled(intent), undefined, `${stepId} residue`);
  }
});

test("histories of other PRs in the same bucket stay separate", async () => {
  const ours = fixture(4);
  const sibling = fixture(installedSteps.length, { ...installed, number: 43, storage: ours.w });
  const third = fixture(recordIndex("record-container"), { ...installed, number: 44, storage: ours.w, pending: true });
  assert.ok(await ours.read());
  assert.equal(await ours.readInstalled(), undefined);
  assert.ok(await sibling.readInstalled());
  assert.equal(await sibling.read(), undefined);
  assert.ok(await third.readInstalled(third.intent));
  assert.equal(await third.read(third.intent), undefined);
});

test("both paths require every queue to be removed", async () => {
  for (const sequence of [ordinarySteps, installedSteps]) {
    const { read, readInstalled, queues } = fixture(3, { sequence });
    const last = queues.removed.pop();
    assert.equal(await read(), undefined);
    assert.equal(await readInstalled(), undefined);
    queues.removed.push(last);
    assert.ok(await (sequence === ordinarySteps ? read() : readInstalled()));
  }
  assert.equal(await retirementProgress({}, {}, undefined), undefined);
  assert.equal(await installedRetirementProgress({}, {}, undefined), undefined);
});

test("the record state is derived only from a verified installed progress", async () => {
  const { read } = fixture(5);
  assert.equal(retiringRecordState(await read()), undefined);
  const { readInstalled } = fixture(recordIndex("record-services") + 1, installed);
  const progress = await readInstalled();
  assert.deepEqual(retiringRecordState(progress), { afterStep: "api-service", phase: "empty" });
  for (const tampered of [
    undefined, null, {}, [], { ...progress, afterStep: "api-service" }, { ...progress, next: "database-access" },
    { ...progress, completed: progress.completed.slice(1) }, { ...progress, completed: progress.completed.slice(0, -1) },
    { ...progress, completed: [...progress.completed].reverse() }, { ...progress, completed: "x" },
    { ...progress, completed: [...progress.completed, progress.completed[0]] },
    { ...progress, completed: progress.completed.map((pair, index) =>
      index === 0 ? { ...pair, completion: progress.completed[1].completion } : pair) },
    { ...progress, completed: progress.completed.map((pair, index) =>
      index === 0 ? { intent: pair.intent } : pair) },
  ]) {
    assert.equal(retiringRecordState(tampered), undefined);
  }
  assert.deepEqual(progress, await readInstalled());
});
