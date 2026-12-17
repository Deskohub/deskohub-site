import assert from "node:assert/strict";
import { previewQueueTopics } from "../../../workspace-cloud-run/src/preview-environment.mjs";
import { queueRemovalFixture } from "./preview-queue-removal.test-utils.mjs";
import { removeNextPreviewQueue } from "./remove-drained-queue.mjs";

export const interruptedRemoval=async ({start=0, conflict=false, merged=true}={})=>{
  const {mock,suite,journals,closed}=queueRemovalFixture();
  const current=await closed(1,merged);
  return interruptQueue(current,{mock,suite,journals},start,conflict);
};

export const interruptQueue=async(current,{mock,suite,journals},start,conflict=false)=>{
  const {options,run,hooks,removed,row}=current;
  for(const topic of previewQueueTopics.slice(0,start)){
    assert.deepEqual(await removeNextPreviewQueue(options),{state:"queue-removed",topic});
  }
  const topic=previewQueueTopics[start];
  if(conflict)hooks.beforeDelete=()=>new Response(null,{status:409});
  else hooks.deleted=()=>{throw new Error("unconfirmed deletion")};
  assert.equal((await removeNextPreviewQueue(options)).state,"unknown");
  assert.deepEqual(removed,previewQueueTopics.slice(0,start+1));
  assert.equal(JSON.parse(mock.storage.objects.get(row(topic)).text).status,"deleting");
  hooks.beforeDelete=undefined;
  hooks.deleted=undefined;
  const marker=mock.storage.objects.get(row(topic));
  const previous=run.candidate.run;
  const next={...previous,head_sha:"d".repeat(40)};
  previous.status="completed";
  previous.conclusion="failure";
  const calls=[];
  const approvals=[];
  const nextId=String(Number(options.env.GITHUB_RUN_ID)+1000);
  const again={
    ...options,
    env:{...options.env,GITHUB_RUN_ID:nextId,GITHUB_SHA:next.head_sha,GITHUB_WORKFLOW_SHA:next.head_sha},
    authorizeMarkerCleanup:async function(permission){
      assert.equal(arguments.length,1);
      assert.equal(this,undefined);
      assert.ok(Object.isFrozen(permission));
      approvals.push(permission);
      return hooks.cleanup?hooks.cleanup(permission):true;
    },
    request:async(input,init)=>{
      const url=new URL(input);
      calls.push({url,method:init.method});
      const answer=await hooks.during?.(url,init);
      if(answer)return answer;
      if(url.host==="api.github.com" && url.pathname.includes("/actions/runs/"+nextId)&&!url.pathname.endsWith("/approvals")){
        return Response.json({...next,id:Number(nextId)});
      }
      return options.request(input,init);
    },
  };
  run.lease.run_id=nextId;
  return {mock,suite,journals,current,topic,marker,again,calls,approvals,previous};
};
