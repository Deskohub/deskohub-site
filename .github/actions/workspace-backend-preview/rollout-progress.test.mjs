import { test } from "node:test";
import assert from "node:assert/strict";
import { accessToken, bucket, digest, encode, json, sha, world } from "./drain-receipt.test-utils.mjs";
import { changeFor, incomingFor } from "./preview-change-journal.test-utils.mjs";
import { rolloutProgressKey, rolloutProgressSteps } from "./rollout-progress-journal.mjs";
import { finishProgress, readProgress, matchesResult } from "./rollout-progress.mjs";

const steps = ["image", "tasks-worker", "scheduler-worker", "api", "api-access", "frontend-access", "publishing"];

async function fixture(count = steps.length) {
  const desired = incomingFor();
  const change = {
    createdAt: "2026-12-16T10:12:34.567Z", generation: "601",
    entry: changeFor(desired),
  };
  const hooks = {metadata:({url},state)=>{
    const name=decodeURIComponent(url.pathname.split("/").at(-1));
    if(!state.live)return;
    const { observed_at }=JSON.parse(new TextDecoder().decode(state.live.bytes));
    return json(200,{ name,bucket,generation:state.live.generation,timeCreated:observed_at });
  }};
  const store = world({ hooks });
  const image = "sha256:"+digest("9");
  const source = { desired, request: store.request, accessToken };
  const read = () => readProgress(source, change);
  const key = (index) => rolloutProgressKey(desired.environment_id, desired.version.head_sha, steps[index]);
  const stored = (index) => store.at(key(index));
  const result = (index) => ({
    change, image, identity:digest("b"), claim: { run_id: String(800+index), workflow_sha: sha("f") },
    build: { generation:"730", claim:null },
  });
  const state = (index) => digest(String(index+1));
  const next = (prior, index, allowed) => finishProgress(source, prior, result(index), state(index), allowed);
  const alter = (index, values) => {
    const row = stored(index).live;
    row.bytes = encode({...JSON.parse(new TextDecoder().decode(row.bytes)),...values});
  };
  let progress = await read();
  for(let i=0; i<count; i++){
    progress = await next(progress, i, () => true);
    assert.ok(progress, steps[i]);
  }
  return {change, key, read, stored, next, progress, alter, state, store};
}

test("every approved prefix can move only to its own next step", async()=>{
  assert.deepEqual(steps,rolloutProgressSteps);
  const {read,state,next}=await fixture(0);
  for(let i=0;i<steps.length;i++){
    const current=await read();
    assert.equal(current.next,steps[i]);
    assert.equal(current.completed.length,i);
    const fresh=await next(current,i,()=>true);
    assert.deepEqual(fresh,await read());
    assert.equal(matchesResult(fresh,state(i)),true);
    assert.equal(matchesResult(fresh,digest("9")),false);
    assert.equal(await next(current,i,()=>true),undefined);
  }
  assert.equal((await read()).next,undefined);
});

test("refuses a second step that raced the original write, or any result without authorization",async()=>{
  const {progress,read,next}=await fixture(1);
  assert.equal(await next(progress,1,()=>"true"),undefined);
  assert.deepEqual(await read(),progress);
  const attempts = await Promise.all([next(progress,1,()=>true),next(progress,1,()=>true)]);
  assert.equal(attempts.filter(Boolean).length,1);
});

for (const [field, value] of Object.entries({
  change_generation:"891", previous_generation:"334", build_generation:"731", before_digest:digest("7"),
  change_digest:digest("c"), after_digest:digest("d"), image_digest:"sha256:"+digest("1"), workflow_id:"3021",
  run_id:"217", controller_sha:sha("a"), observed_at:"2026-12-16T02:11:00.000Z",
})) {
  test("a changed "+field+" breaks the chain even when the record is still well formed", async()=>{
    const {read,alter}=await fixture(3);
    alter(1,{[field]:value});
    assert.equal(!!await read(),false);
  });
}

test("a replacement of the final writer cannot confirm the same live state",async()=>{
  const {read,state,alter}=await fixture(2);
  alter(1,{run_id:"1234567"});
  assert.equal(matchesResult(await read(),state(1)),false);
});

test("a gap, an unverified tail or a future observation blocks progress",async()=>{
  for(const kind of ["gap","tail","future","change"]){
    const {read,change,stored,alter}=await fixture(3);
    if(kind==="gap")stored(1).live=undefined;
    if(kind==="tail")stored(5).softDeleted.push("79");
    if(kind==="future")alter(2,{observed_at:"2126-12-16T13:02:01.111Z"});
    if(kind==="change")change.entry.previous_deployment_id="dpl_other";
    assert.equal(!!await read(),false,kind);
  }
});

test("the published evidence carries the full original stage and the stable identities for later shutdown",async()=>{
  for(const field of ["identity_digest","stage_digest","run_id","after_digest"]){
    const {progress,read,alter,state}=await fixture();
    const last=steps.length-1;
    const entry=progress.completed[last].entry;
    assert.equal(entry.stage_digest,state(last));
    assert.equal(entry.identity_digest,digest("b"));
    alter(last,{[field]:field==="run_id"?"89888":digest("e")});
    assert.equal(await read(),undefined);
  }
});

test("even the first published image must use a different build generation from the handoff",async()=>{
  const {read,change,alter,progress}=await fixture(1);
  assert.deepEqual(await read(),progress);
  alter(0,{build_generation:change.entry.build_generation});
  assert.equal(await read(),undefined);
});
