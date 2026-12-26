import assert from "node:assert/strict";
import { test } from "node:test";
import { desiredFor, digest, encode, json, receiptFor, sha } from "./drain-receipt.test-utils.mjs";
import { retirementCompletion, retirementIntent, retirementProgress } from "./retirement-history.mjs";
import {
  callbackOriginDigest, encodeDigest, fixture, instant, ordinarySteps,
} from "./retirement-history.test-utils.mjs";
import { canonicalRetirement } from "./retirement-record.mjs";

const steps = ordinarySteps;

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

const recordSteps = ["record-frontend", "record-services", "record-container"];

test("the ordinary history positively proves every record step key unused, at every stage and with a pending step",async()=>{
  const states=[[0,false],[0,true],[5,false],[5,true],[steps.length-1,true],[steps.length,false]];
  for (const [n,pending] of states){
    const {w,read,storedStep,keyOf,intent}=fixture(n,{pending});
    const expected=pending?intent:undefined;
    const progress=await read(expected);
    assert.ok(progress,`${n} ${pending}`);
    for (const stepId of recordSteps){
      for (const phase of ["intent","completion"]){
        const row=storedStep(stepId,phase);
        const occupy=[
          ()=>w.write(keyOf(stepId,phase),encode({...(intent?.entry??{}),step_id:stepId,phase})),
          ()=>w.write(keyOf(stepId,phase),encode({})),
          ()=>w.write(keyOf(stepId,phase),new Uint8Array([0x7b])),
          ()=>{row.softDeleted.push("31");},
          ()=>{row.noncurrent.push({generation:"32",bytes:encode({})});},
        ];
        for (const [kind,apply] of occupy.entries()){
          apply();
          assert.equal(await read(expected),undefined,`${n} ${pending} ${stepId} ${phase} ${kind}`);
          row.live=undefined; row.noncurrent.length=0; row.softDeleted.length=0;
        }
      }
    }
    assert.deepEqual(await read(expected),progress);
  }
});

test("an unreadable record step key never counts as unused on the ordinary path",async()=>{
  const {read,hooks}=fixture(steps.length-1);
  assert.ok(await read());
  for (const stepId of recordSteps){
    for (const flag of ["versions","softDeleted"]){
      hooks.list=(listed,{url})=>listed===flag&&url.searchParams.get("prefix").includes(`/${stepId}/`)?json(503,{}):undefined;
      assert.equal(await read(),undefined,`${stepId} ${flag}`);
    }
  }
  hooks.list=(_flag,{url})=>url.searchParams.get("prefix").includes("/record-container/completion")?json(200,{items:"x"}):undefined;
  assert.equal(await read(),undefined);
  delete hooks.list;
  assert.ok(await read());
});
