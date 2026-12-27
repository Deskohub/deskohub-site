import assert from "node:assert/strict";
import { extendFixture } from "./request-history.test-utils.mjs";
import * as Redacted from "effect/Redacted";
import { previewQueueLogicalIds, previewQueueTopics } from "../../../workspace-cloud-run/src/preview-environment.mjs";
import { sampleClosedDrain } from "../../../../.github/actions/workspace-backend-preview/closure-controller.mjs";
import { recordPreviewDrain } from "../../../../.github/actions/workspace-backend-preview/drain-controller.mjs";
import { queueName } from "../../../../.github/actions/workspace-backend-preview/queue.test-utils.mjs";
import { publishedScope } from "../../../../.github/actions/workspace-backend-preview/completed-rollout.mjs";
import { readRemainingStage } from "../../../../.github/actions/workspace-backend-preview/retiring-stage.mjs";
import { closedDrainScope } from "../../../../.github/actions/workspace-backend-preview/queue-retirement-controller.mjs";
import { closedDrainTarget } from "../../../../.github/actions/workspace-backend-preview/queue-retirement-inventory.mjs";
import { accessToken as journalAccessToken, bucket, world } from "../../../../.github/actions/workspace-backend-preview/drain-receipt.test-utils.mjs";
import { queueRemovalKey } from "../../../../.github/actions/workspace-backend-preview/queue-removal-journal.mjs";
import { evidenceDigest } from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { drainFixture } from "./preview-drain.test-utils.mjs";

export const queueRemovalFixture = () => {
  const {mock,suite,forPr}=drainFixture({ recordCalls: false });
  // One synthetic durable bucket shared by the independent PRs.
  const journals=world({recordCalls:false,hooks:{
    metadata:async ({url},entry)=>{
      if(!entry.live)return;
      const name=decodeURIComponent(url.pathname.split("/").at(-1));
      const {observed_at}=JSON.parse(new TextDecoder().decode(entry.live.bytes));
      return Response.json({bucket,name,generation:entry.live.generation,timeCreated:observed_at});
    },
  }});
  const closed=async (number=1,merged=true)=>{
    const current=forPr(number);
    await current.drain();
    assert.deepEqual(await recordPreviewDrain(current.options),{state:"drain-recorded"});
    current.close(merged);
    // Model a later run after closure, without sleeping or changing the
    // process clock used by the real state store's lease.
    const receipt=current.record.live();
    const recorded=JSON.parse(receipt.bytes);
    const earlier=new Date(Date.now()-60000).toISOString();
    current.capture.creation=earlier;
    const observed={...recorded,observed_at:earlier};
    receipt.bytes=JSON.stringify(observed);
    const confirmation=current.confirmation.live();
    current.capture.confirmed=earlier;
    confirmation.bytes=JSON.stringify({
      ...JSON.parse(confirmation.bytes),receipt_digest:evidenceDigest(observed),observed_at:earlier,
    });
    const closedAt=new Date(Date.now()-30000).toISOString().replace(/\.\d+Z$/,"Z");
    Object.assign(current.pr,{closed_at:closedAt,merged_at:merged?closedAt:null});
    return removingQueues(current,mock,journals);
  };
  return {mock,suite,closed,journals};
};

export function removingQueues(current,mock,journals, journalToken=journalAccessToken) {
  const removed=[];
  const cloud=mock.sandbox.queues;
  const {desired,run}=current;
  const row=(topic)=>run.prefix+previewQueueLogicalIds[topic]+".json";
  const name=(topic)=>queueName(desired,topic);
  const journal=(topic)=>journals.at(queueRemovalKey(desired.environment_id,topic));
  const approvals=[];
  const authorizeQueueRemoval=async function(target){
    assert.equal(this,undefined);
    assert.equal(arguments.length,1);
    assert.ok(Object.isFrozen(target));
    approvals.push(target);
    return hooks.approve?hooks.approve(target):true;
  };
  const hooks={};
  const request=async(input,init)=>{
    const url=new URL(input);
    const reply=await hooks.intercept?.(url,init);
    if(reply) return reply;
    if(init.headers?.Authorization==="Bearer "+journalToken){
      const key=url.searchParams.get("prefix")??url.searchParams.get("name")??decodeURIComponent(url.pathname.split("/o/")[1]??"");
      if(key)assert.ok(key.startsWith("preview-queue-removals/v1/"));
      const result=await journals.request(input,{...init,headers:{...init.headers,Authorization:"Bearer "+journalAccessToken}});
      return (await hooks.journal?.(url,init,result))??result;
    }
    if(url.hostname==="cloudtasks.googleapis.com" && init.method==="DELETE"){
      const topic=previewQueueTopics.find((item)=>url.pathname==="/v2/"+name(item));
      assert.ok(topic && !url.search);
      assert.equal(init.redirect,"error");
      assert.equal(init.body,undefined);
      const exact=name(topic);
      assert.equal(mock.storage.objects.has(run.prefix+"__lease__.json"),true);
      assert.equal(JSON.parse(mock.storage.objects.get(row(topic)).text).status,"deleting");
      assert.equal(cloud.queues.has(exact),true);
      removed.push(topic);
      const blocked=await hooks.beforeDelete?.(topic);
      if (blocked) return blocked;
      mock.resources.delete(exact);
      cloud.queues.delete(exact);
      cloud.queuePolicies.delete(exact);
      return (await hooks.deleted?.(topic)) ?? Response.json({});
    }
    return current.options.request(input,init);
  };
  const options={...current.options,request,journalAccessToken:journalToken,authorizeQueueRemoval};
  const inspect=async(from=0)=>{
    const remaining=previewQueueTopics.slice(from);
    const snapshot=await sampleClosedDrain(options);
    const scope=await publishedScope(options,closedDrainScope(options,snapshot),snapshot.build);
    const target=await closedDrainTarget(scope,snapshot.build);
    const stage=await readRemainingStage(scope,target,snapshot,remaining);
    assert.ok(stage);
    return {
      scope,target,stage,
      input:{remaining,bindings:target.bindings,generations:stage.generations,request,
        accessToken:Redacted.make(options.sandboxAccessToken)},
    };
  };
  return extendFixture(current, { options, inspect, hooks, removed, row, name, cloud, journal, approvals });
}
