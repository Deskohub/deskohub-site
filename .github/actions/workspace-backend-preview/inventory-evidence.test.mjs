import assert from "node:assert/strict";
import { test } from "node:test";
import { allInventoryChecksPass, copyDataFields, evidenceDigest, hasSingleJsonMember } from "./inventory-evidence.mjs";

test("a parsed object needs exactly one top-level field, including duplicate keys in the JSON", () => {
  for (const [source, expected] of [
    ["{}", false],
    ['{"a":1}', true],
    ['{"a":1,"b":2}', false],
    ['{"a":1,"a":2}', false],
    ['{"a":1,"\\u0061":2}', false],
    ['{"a":["x","y",{"key":"value","other":null}]}', true],
    ['{"a":"escaped quote \\", followed by a comma"}', true],
    ['{"a":"escaped backslash \\\\","a":false}', false],
    ['{"a\\",b":{}}', true],
  ]) {
    assert.doesNotThrow(() => JSON.parse(source));
    assert.equal(hasSingleJsonMember(source), expected, source);
  }
});

test("a durable evidence digest ignores object property order but retains array order and exact values", () => {
  const snapshot = { names: ["a", "b"], claims: { status: "quiet", generation: "7" } };
  const expected = evidenceDigest(snapshot);
  assert.match(expected, /^[0-9a-f]{64}$/);
  assert.equal(evidenceDigest({ claims: { generation: "7", status: "quiet" }, names: ["a", "b"] }), expected);
  assert.notEqual(evidenceDigest({ ...snapshot, names: ["b", "a"] }), expected);
  assert.notEqual(evidenceDigest({ ...snapshot, claims: { status: "quiet", generation: 7 } }), expected);
});


test("copy only own data fields from a plain record without invoking accessors", () => {
  const valid = { x: 1, y: 2 };
  const names = ["y", "x"];
  const copy = copyDataFields(valid, names);
  assert.deepEqual(copy, valid);
  valid.x = 0;
  assert.equal(copy.x, 1);
  for (const value of [
    null, [], { x: 1 }, { ...valid, z: 3 }, { ...valid, [Symbol("x")]: true },
    Object.create(valid), Object.defineProperty({ x: 1 }, "y", { value: 2 }),
    { x: 1, get y() { throw new Error("unexpected access"); } },
  ]) assert.equal(copyDataFields(value, names), undefined);
});

test("inventory reads have a bounded number in flight and finish all successful checks",async()=>{
  let active=0, peak=0, completed=0;
  const check=async()=>{
    peak=Math.max(peak,++active);
    await Promise.resolve();
    active--;
    completed++;
    return true;
  };
  assert.equal(await allInventoryChecksPass([]),true);
  assert.equal(await allInventoryChecksPass(Array(13).fill(check)),true);
  assert.equal(peak,4);
  assert.equal(completed,13);
  assert.equal(active,0);
});

test("doubt stops new inventory reads and waits for every outstanding result",async()=>{
  for (const refusal of [()=>false,async()=>undefined,async()=>1,()=>{throw new Error();},async()=>{throw new Error();}]) {
    const {promise,resolve}=Promise.withResolvers();
    const seen=[];
    const waiting=async()=>{seen.push("started");await promise;seen.push("finished");return true;};
    let settled=false;
    const task=allInventoryChecksPass([refusal,waiting,waiting,waiting,async()=>{seen.push("late");return true;}]);
    task.then(()=>{settled=true;});
    await new Promise((resume)=>setImmediate(resume));
    const started=seen.length;
    assert.ok(started<=3);
    if (started>0) assert.equal(settled,false);
    resolve();
    assert.equal(await task,false);
    assert.deepEqual(seen,[...Array(started).fill("started"),...Array(started).fill("finished")]);
  }
});
