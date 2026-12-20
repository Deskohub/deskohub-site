import assert from "node:assert/strict";
import { test } from "node:test";
import {
  previewDeliverySteps, previewQueueTopics,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { accessToken, bucket, desiredFor, digest, encode, json, receiptFor, sha, world } from "./drain-receipt.test-utils.mjs";
import { retirementKey } from "./retirement-journal.mjs";
import { retirementCompletion, retirementIntent, retirementProgress } from "./retirement-history.mjs";
import { canonicalRetirement } from "./retirement-record.mjs";

const steps = [...previewDeliverySteps.map(({ id }) => id), "image-repository"];
const instant = (ms) => new Date(Date.parse("2026-09-10T08:03:00Z") + ms).toISOString();
const entryTime = (index, phase) => instant(10 * index + (phase === "intent" ? 1 : 2));
const encodeDigest = (n) => n.toString(16).padStart(64, "0");
const callbackOriginDigest = digest("c");

const fixture = (count, { pending = false, number = 42, storage } = {}) => {
  const desired = desiredFor(number);
  const recorded = receiptFor(desired, { observed_at: instant(-2000) });
  const snapshot = {
    closure: { closed_at: "2026-09-10T08:03:00Z" },
    claim: { workflow_id: recorded.workflow_id }, build: { generation: recorded.build_generation },
  };
  const queues = {
    stored: { receipt: recorded, generation: "14", confirmationGeneration: "18" },
    removed: previewQueueTopics.map((topic) => ({ entry: { topic } })),
    previous: { generation: "15", digest: encodeDigest(0), createdAt: instant(0) },
  };
  const hooks = {
    metadata: ({url}, {live}) => {
      if (!live) return;
      const name = decodeURIComponent(url.pathname.split("/").at(-1));
      const { observed_at } = JSON.parse(new TextDecoder().decode(live.bytes));
      return json(200, { name, bucket, generation: live.generation, timeCreated: observed_at });
    },
  };
  const w = storage ?? world({ hooks });
  const key = (i, phase) => retirementKey(desired.environment_id, steps[i], phase);
  const stored = (i, phase) => w.at(key(i, phase));
  const read = (expected) => retirementProgress({desired, accessToken, request:w.request},snapshot,queues,expected);
  let previous = queues.previous;
  const completed = [];
  let intent;
  const save = (index, entry) => {
    const generation = w.write(key(index, entry.phase), encode(entry));
    return { generation, createdAt: entry.observed_at, entry };
  };
  for (let i=0;i<count+Number(pending);i++) {
    intent = save(i,{
      schema:"workspace-preview-retirement/v2",
      repository_id:recorded.repository_id,
      pr_number:recorded.pr_number,
      environment_id:recorded.environment_id,
      head_sha:recorded.head_sha,
      step_id:steps[i],
      phase:"intent",
      drain_generation:queues.stored.generation,
      previous_generation:previous.generation,
      approval_digest:recorded.approval_digest,
      build_generation:recorded.build_generation,
      writer_endpoint:digest("7"),
      callback_origin_digest:callbackOriginDigest,
      image_digest:"sha256:"+digest("a"),
      before_digest:previous.digest,
      marker_digest:encodeDigest(100+i),
      workflow_id:recorded.workflow_id,
      run_id:String(2000+i),
      run_attempt:"1",
      controller_sha:sha(i%2?"e":"d"),
      closed_at:snapshot.closure.closed_at,
      observed_at:entryTime(i,"intent"),
    });
    if (i===count) break;
    const completion=save(i,{
      ...intent.entry, phase:"completion", observed_at:entryTime(i,"completion"),
      intent_generation:intent.generation, after_digest:encodeDigest(i+1),
    });
    completed.push({intent,completion});
    previous={generation:completion.generation,digest:completion.entry.after_digest,createdAt:completion.createdAt};
  }
  return { w, read, stored, queues, snapshot, previous, completed, intent, hooks };
};

for (let n=0;n<=steps.length;n++) {
  test("requires a continuous, read-only retirement history after "+(steps[n-1]??"the last queue"),async()=>{
    const {w,read,completed,previous}=fixture(n);
    const progress=await read();
    assert.deepEqual(progress,{completed,previous,afterStep:steps[n-1]??null,next:steps[n]});
    assert.ok(w.calls.every(({init})=>init.method==="GET"));
  });
}

test("a pending intent blocks a fresh operation and can only be verified as the current run's exact write",async()=>{
  for (const n of [0,5,steps.length-1]){
    const {intent,read,completed,previous}=fixture(n,{pending:true});
    assert.equal(await read(),undefined);
    assert.deepEqual(await read(intent),{completed,previous,afterStep:steps[n-1]??null,next:steps[n]});
    assert.equal(await read({...intent,generation:"244"}),undefined);
    assert.equal(await read({...intent,entry:{...intent.entry,marker_digest:digest("9")}}),undefined);
    assert.equal(await fixture(n).read(intent),undefined);
    assert.equal(await fixture(n+1).read(intent),undefined);
  }
});

test("no missing, superseded or unreadable record is equivalent to an unused step",async()=>{
  const {w,read,stored,queues,hooks}=fixture(4);
  const sibling=fixture(1,{number:43,storage:w});
  for (const phase of ["intent","completion"]){
    for (const i of [0,2,3]){
      const row=stored(i,phase);
      const original=row.live;
      row.live=undefined;
      assert.equal(await read(),undefined);
      row.live=original;
      row.softDeleted.push("99");
      assert.equal(await read(),undefined);
      row.softDeleted.length=0;
    }
    const last=stored(steps.length-1,phase);
    last.softDeleted.push("21");
    assert.equal(await read(),undefined);
    last.softDeleted.length=0;
  }
  const last=queues.removed.pop();
  assert.equal(await read(),undefined);
  queues.removed.push(last);
  assert.ok(await read());
  hooks.list=()=>json(403,{});
  assert.equal(await read(),undefined);
  delete hooks.list;
  assert.ok(await sibling.read());
});

test("each link checks the preceding generation and digest and binds the same drain, build, writer, image and run",async()=>{
  const {read,stored,completed}=fixture(3);
  const patch=(phase,update)=>{
    const row=completed[1][phase];
    stored(1,phase).live.bytes=encode({...row.entry,...update});
  };
  for (const update of [
    {previous_generation:"411"}, {drain_generation:"411"}, {build_generation:"411"},
    {approval_digest:digest("8")}, {before_digest:digest("b")}, {writer_endpoint:digest("5")},
    {callback_origin_digest:digest("5")},
    {image_digest:"sha256:"+digest("8")}, {workflow_id:"42"}, {closed_at:"2026-09-10T08:02:59Z"},
  ]){
    for(const phase of ["intent","completion"])patch(phase,update);
    assert.equal(await read(),undefined,Object.keys(update)[0]);
  }
  patch("intent",{});
  for (const update of [
    {run_id:"42"}, {controller_sha:sha("a")}, {marker_digest:digest("9")}, {intent_generation:"421"},
    {after_digest:digest("9")}, {observed_at:instant(10)}, {observed_at:instant(50)},
    {callback_origin_digest:digest("9")},
  ]){
    patch("completion",update);
    assert.equal(await read(),undefined,Object.keys(update)[0]);
  }
  patch("completion",{});
  for (const observed_at of [instant(1),new Date(Date.now()+1_000_000).toISOString()]){
    patch("intent",{observed_at});
    assert.equal(await read(),undefined);
  }
  patch("intent",{});
  assert.ok(await read());
});

test("every step of the history keeps the first step's exact callback origin digest, without the worker",async()=>{
  const {read,stored,completed}=fixture(steps.length);
  const progress=await read();
  assert.ok(progress);
  for (const {intent,completion} of progress.completed){
    assert.equal(intent.entry.callback_origin_digest,callbackOriginDigest);
    assert.equal(completion.entry.callback_origin_digest,callbackOriginDigest);
  }
  for (const index of [1,steps.length-1]){
    for (const phase of ["intent","completion"]){
      const row=stored(index,phase);
      const original=row.live.bytes;
      row.live.bytes=encode({...completed[index][phase].entry,callback_origin_digest:digest("d")});
      assert.equal(await read(),undefined,`${index} ${phase}`);
      row.live.bytes=original;
    }
  }
  assert.ok(await read());
});

test("a v1 record or a record without a callback origin digest anywhere in the history blocks progress",async()=>{
  const {read,stored,completed}=fixture(4);
  for (const index of [0,3]){
    for (const phase of ["intent","completion"]){
      const row=stored(index,phase);
      const original=row.live.bytes;
      const {callback_origin_digest:_origin,...legacy}=completed[index][phase].entry;
      for (const entry of [
        {...legacy,schema:"workspace-preview-retirement/v1"},
        legacy,
        {...completed[index][phase].entry,schema:"workspace-preview-retirement/v1"},
      ]){
        row.live.bytes=encode(entry);
        assert.equal(await read(),undefined,`${index} ${phase}`);
      }
      row.live.bytes=original;
    }
  }
  assert.ok(await read());
});

const intentSource = (callback, {afterStep=null,next=steps[0]}={}) => {
  const desired=desiredFor(42);
  const recorded=receiptFor(desired,{observed_at:instant(-2000)});
  const claim={
    repository_id:recorded.repository_id, pr_number:recorded.pr_number, environment_id:recorded.environment_id,
    head_sha:recorded.head_sha, workflow_id:recorded.workflow_id, run_id:"2000", run_attempt:"1", workflow_sha:sha("d"),
  };
  const before={
    snapshot:{claim,closure:{closed_at:"2026-09-10T08:03:00Z"},build:{generation:recorded.build_generation}},
    queues:{stored:{receipt:recorded,generation:"14"}},
    progress:{afterStep,next,previous:{generation:"15",digest:encodeDigest(0)}},
    target:{expected:{writerEndpoint:digest("7"),callbackOriginDigest:callback,rollout:{image_digest:"sha256:"+digest("a")}}},
  };
  const scope=(phase)=>({
    repositoryId:recorded.repository_id, prNumber:recorded.pr_number, environmentId:recorded.environment_id,
    headSha:recorded.head_sha, stepId:next, phase,
  });
  return {before,scope};
};

test("an intent records the approved callback origin digest right after the writer endpoint, and its completion keeps it",()=>{
  const {before,scope}=intentSource(callbackOriginDigest);
  const intent=retirementIntent(before,encodeDigest(100));
  const keys=Object.keys(intent);
  assert.equal(keys[keys.indexOf("writer_endpoint")+1],"callback_origin_digest");
  assert.equal(intent.callback_origin_digest,callbackOriginDigest);
  assert.deepEqual(canonicalRetirement(intent,scope("intent")),intent);
  before.target.expected.callbackOriginDigest=digest("d");
  assert.equal(intent.callback_origin_digest,callbackOriginDigest);
  const stored={generation:"16",createdAt:intent.observed_at,entry:intent};
  const completion=retirementCompletion(stored,encodeDigest(1),intent.observed_at);
  assert.notEqual(completion,intent);
  assert.equal(completion.callback_origin_digest,callbackOriginDigest);
  assert.deepEqual(canonicalRetirement(completion,scope("completion")),completion);
  completion.callback_origin_digest=digest("e");
  assert.equal(intent.callback_origin_digest,callbackOriginDigest);
});

test("an intent with a missing, raw or malformed callback origin is never canonical",()=>{
  for (const callback of [
    undefined, null, "", "https://pr-42.preview.example.test", "https://pr-42.preview.example.test/",
    digest("C"), "sha256:"+digest("c"), digest("c").slice(1), digest("c")+"0", {toString:()=>digest("c")},
  ]){
    const {before,scope}=intentSource(callback);
    assert.equal(canonicalRetirement(retirementIntent(before,encodeDigest(100)),scope("intent")),undefined,String(callback));
  }
});
