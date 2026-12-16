import assert from "node:assert/strict";
import { test } from "node:test";
import { firstWritePermissions } from "./first-write-permissions.mjs";

const allow = () => true;
const final = (check = allow) => ({ logicalId: "frontend", check });

test("one observation serves only permissions already waiting when the read starts", async () => {
  const started = Promise.withResolvers();
  const first = Promise.withResolvers();
  let reads = 0;
  const phase = firstWritePermissions(["api", "worker", "scheduler"], () => {
    reads++;
    if (reads > 1) return true;
    started.resolve();
    return first.promise;
  });
  const api = phase.beforeWrite("api");
  const worker = phase.beforeWrite("worker");
  await started.promise;
  assert.equal(await phase.beforeWrite("scheduler"), true);
  assert.equal(reads, 2);
  first.resolve(true);
  assert.deepEqual(await Promise.all([api, worker]), [true, true]);
  assert.equal(phase.finish(), true);
  assert.equal(phase.finish(), false);
  assert.equal(await phase.beforeWrite("api"), false);
});

test("final evidence precedes a new authority check and can be consumed only once", async () => {
  const calls = [];
  const evidence = { ids: ["one"] };
  const phase = firstWritePermissions(["api", "frontend"], () => {
    calls.push("authority");
    return true;
  }, final((received) => {
    assert.equal(received, evidence);
    calls.push("evidence");
    return true;
  }));
  assert.equal(await phase.beforeWrite("api"), true);
  assert.equal(await phase.beforeWrite("frontend", evidence), true);
  assert.deepEqual(calls, ["authority", "evidence", "authority"]);
  assert.equal(phase.finish(), true);
  assert.equal(await phase.beforeWrite("frontend", evidence), false);
  assert.equal(calls.length, 3);
});

for (const [why, attempt] of [
  ["a repeated permission", (phase) => phase.beforeWrite("api")],
  ["an unknown permission", (phase) => phase.beforeWrite("other")],
  ["a concurrent final write", (phase) => phase.beforeWrite("frontend", {})],
  ["an early confirmation", (phase) => phase.finish()],
]) {
  test(why + " closes every waiting permission", async () => {
    let checked = false;
    const phase = firstWritePermissions(["api", "frontend"], allow, final(() => {
      checked = true;
      return true;
    }));
    const first = phase.beforeWrite("api");
    assert.equal(await attempt(phase), false);
    assert.equal(await first, false);
    assert.equal(checked, false);
    assert.equal(await phase.beforeWrite("frontend", {}), false);
    assert.equal(phase.finish(), false);
  });
}

test("early final evidence and evidence on a different resource close the phase before any observation", async () => {
  for (const id of ["api", "frontend"]) {
    let reads = 0;
    const check = () => { reads++; return true; };
    const phase = firstWritePermissions(["api", "frontend"], check, final(check));
    assert.equal(await phase.beforeWrite(id, {}), false);
    assert.equal(await phase.beforeWrite("api"), false);
    assert.equal(phase.finish(), false);
    assert.equal(reads, 0);
  }
});

test("finishing while the last check awaits a response invalidates that check", async () => {
  const start = Promise.withResolvers();
  const result = Promise.withResolvers();
  const phase = firstWritePermissions(["api"], () => { start.resolve(); return result.promise; });
  const check = phase.beforeWrite("api");
  await start.promise;
  assert.equal(phase.finish(), false);
  result.resolve(true);
  assert.equal(await check, false);
  assert.equal(phase.finish(), false);
});

for (const [reason, check] of [
  ["refusal", () => false], ["non-boolean", () => "yes"],
  ["throw", () => { throw new Error("provider"); }], ["rejection", () => Promise.reject(new Error("provider"))],
]) {
  test("a " + reason + " from authority or the final check closes the phase", async () => {
    for (const finalFails of [false, true]) {
      const phase = firstWritePermissions(["frontend"], finalFails ? allow : check, final(finalFails ? check : allow));
      assert.equal(await phase.beforeWrite("frontend", {}), false);
      assert.equal(phase.finish(), false);
    }
  });
}
