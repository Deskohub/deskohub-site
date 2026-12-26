import { test } from "node:test";
import assert from "node:assert/strict";
import { approvalKeys } from "./approval-record.mjs";
import { accessToken, bucket, digest, encode, json, sha, world } from "./drain-receipt.test-utils.mjs";
import { previewChangeKey } from "./preview-change-journal.mjs";
import { callbackOriginDigest, changeFor, incomingFor } from "./preview-change-journal.test-utils.mjs";
import { copyRolloutHistory, extendRolloutHistory } from "./rollout-history.mjs";
import { readRolloutHistory } from "./rollout-ledger.mjs";

const time=(minute)=>new Date(Date.UTC(2026,11,16,10,minute,30)).toISOString();
const approvalFor=(change)=>Object.fromEntries(approvalKeys.map(key=>[key,change[key]]));
const fixture=(prNumber=42) => {
  const desired=incomingFor(prNumber,sha("c"));
  const key=(letter)=>previewChangeKey(desired.environment_id,sha(letter));
  const recent=changeFor(desired,{ previous_head_sha:sha("b"), previous_deployment_id:"dpl_middle",
    observed_at:time(10),previous_image_digest:"sha256:"+digest("9") });
  const first=changeFor(incomingFor(prNumber),{ vercel_deployment_id:"dpl_middle",
    observed_at:time(5),approval_generation:"5",build_generation:"6",run_id:"123",
    controller_sha:sha("e") });
  const stamps=new Map([[key("b"),time(6)],[key("c"),time(11)]]);
  const hooks={metadata:({url},state)=>{
    const name=decodeURIComponent(url.pathname.split("/").at(-1));
    if(!state.live)return;
    return json(200,{ name,bucket,generation:state.live.generation,timeCreated:stamps.get(name)??time(1) });
  }};
  const store=world({hooks});
  store.write(key("b"),encode(first));
  store.write(key("c"),encode(recent));
  const approval=approvalFor(recent);
  const scope={desired,request:store.request,accessToken};
  const read=()=>readRolloutHistory(scope,approval,recent.workflow_id);
  return {desired,key,recent,first,stamps,hooks,store,approval,scope,read};
};

test("walks the approved handoffs back to an unused root, then checks them again oldest first",async()=>{
  for(const number of [42,420]){
    const {read,store,key,first,recent}=fixture(number);
    const result=await read();
    assert.deepEqual(result.records.map(x=>x.entry),[first,recent]);
    assert.deepEqual(result.history,[first,recent].map(e=>({head_sha:e.previous_head_sha,
      deployment_id:e.previous_deployment_id,image_digest:e.previous_image_digest,
      database_branch_id:e.neon_branch_id,writer_endpoint:e.writer_endpoint,
      callback_origin_digest:e.previous_callback_origin_digest})));
    // Every head's own origin digest, oldest first; the latest is the last record's incoming one.
    const origin=(letter)=>callbackOriginDigest(String(number),sha(letter));
    assert.deepEqual(result.history.map(head=>head.callback_origin_digest),[origin("a"),origin("b")]);
    assert.equal(result.records.at(-1).entry.callback_origin_digest,origin("c"));
    const keys=[];
    for(const {url,init} of store.calls){
      assert.equal(init.method,"GET");
      if(url.searchParams.get("alt")==="media")keys.push(decodeURIComponent(url.pathname.split("/").at(-1)));
      if(url.searchParams.has("prefix")) assert.ok(["a","b","c"].map(key).includes(url.searchParams.get("prefix")));
    }
    assert.deepEqual(keys,[key("c"),key("b"),key("b"),key("c")]);
    assert.ok(Object.isFrozen(result.history[0]));
  }
});

test("an unchanged preview has an empty history only on confirmed, complete absence",async()=>{
  const {store,read,key}=fixture();
  const current=store.at(key("c"));
  current.live=undefined;
  assert.deepEqual(await read(),{records:[],history:[]});
  current.softDeleted.push("99");
  assert.equal(await read(),undefined);
});

for (const [label,change] of Object.entries({
  "a different incoming deployment":({approval})=>{approval.vercel_deployment_id="dpl_other";},
  "another PR's approval":({approval})=>{approval.pr_number="420";},
  "a substituted earlier deployment":({first})=>{first.vercel_deployment_id="dpl_other";},
  "a substituted outgoing origin":({recent})=>{recent.previous_callback_origin_digest=digest("e");},
  "a substituted incoming origin":({first})=>{first.callback_origin_digest=digest("e");},
  "an outgoing origin of a sibling head":({recent})=>{recent.previous_callback_origin_digest=callbackOriginDigest("42",sha("d"));},
  "an incoming origin aliasing an older head":({recent,first})=>{recent.callback_origin_digest=first.previous_callback_origin_digest;},
  "a retired change shape":({first})=>{
    first.schema="workspace-preview-change/v1";
    delete first.previous_callback_origin_digest;
    delete first.callback_origin_digest;
  },
  "a reused deployment":({first,recent})=>{first.previous_deployment_id=recent.vercel_deployment_id;},
  "a different database branch":({first})=>{first.neon_branch_id="br-other";},
  "a different writer":({first})=>{first.writer_endpoint=digest("f");},
  "a different workflow":({first})=>{first.workflow_id="777";},
  "a hidden rollback":({first})=>{first.previous_head_sha=sha("c");},
  "a tag collision":({first})=>{first.previous_head_sha="c".repeat(16)+"1".repeat(24);},
  "an out-of-order upload":({first,stamps,key})=>{stamps.set(key("b"),time(11));},
  "a prior upload in the future":({stamps,key})=>{stamps.set(key("c"),"2999-01-01T00:00:00.000Z");},
  "a late root":({store,hooks,key,first})=>{
    let visits=0;
    hooks.list=(flag,{url})=>{
      if(flag==="versions" && url.searchParams.get("prefix")===key("a") && ++visits===2)store.write(key("a"),encode(first));
    };
  },
  "a rewritten earlier object":({store,hooks,key,first})=>{
    let visits=0;
    hooks.media=({url})=>{
      if(decodeURIComponent(url.pathname).endsWith(key("b")) && ++visits===2)store.write(key("b"),encode(first));
    };
  }
})){
  test("does not accept "+label, async()=>{
    const scenario=fixture();
    change(scenario);
    const {first,recent,store,key,read}=scenario;
    store.at(key("b")).live.bytes=encode(first);
    store.at(key("c")).live.bytes=encode(recent);
    assert.equal(await read(),undefined);
    assert.equal(store.uploads().length,0);
  });
}

const headOf=(letter,overrides={})=>({head_sha:sha(letter),deployment_id:"dpl_"+letter,image_digest:"sha256:"+digest(letter==="a"?"1":"9"),
  database_branch_id:"br-stub-42",writer_endpoint:digest("2"),callback_origin_digest:callbackOriginDigest("42",sha(letter)),...overrides});

test("a rollout history keeps each head's callback origin digest, distinct across the whole trail",()=>{
  const history=[headOf("a"),headOf("b")];
  assert.deepEqual(copyRolloutHistory(history,sha("c")),history);
  assert.deepEqual(extendRolloutHistory(history.slice(0,1),history[1],{head_sha:sha("c"),vercel_deployment_id:"dpl_c"}),history);
  const {callback_origin_digest:_origin,...bare}=headOf("b");
  for(const second of [
    bare,
    headOf("b",{callback_origin_digest:undefined}),
    headOf("b",{callback_origin_digest:history[0].callback_origin_digest}),
    headOf("b",{callback_origin_digest:history[0].callback_origin_digest.toUpperCase()}),
    headOf("b",{callback_origin_digest:"sha256:"+history[1].callback_origin_digest}),
    headOf("b",{callback_origin_digest:"https://wp-42-bbbbbbbbbbbbbbbb.preview.invalid"}),
  ]){
    assert.equal(copyRolloutHistory([history[0],second],sha("c")),undefined);
    assert.equal(extendRolloutHistory([history[0]],second,{head_sha:sha("c"),vercel_deployment_id:"dpl_c"}),undefined);
  }
  // The duplicate may sit anywhere in a longer trail.
  assert.equal(copyRolloutHistory([headOf("a"),headOf("b"),headOf("d",{callback_origin_digest:history[0].callback_origin_digest})],sha("c")),undefined);
});
