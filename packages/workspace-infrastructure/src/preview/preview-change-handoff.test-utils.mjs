import assert from "node:assert/strict";
import { previewQueueTopics } from "../../../workspace-cloud-run/src/preview-environment.mjs";
import { approvalStorage } from "../../../../.github/actions/workspace-backend-preview/approval-storage.test-utils.mjs";
import { approvalRecordKey, approvalRecordBytes } from "../../../../.github/actions/workspace-backend-preview/approval-record.mjs";
import { previewChangeKey } from "../../../../.github/actions/workspace-backend-preview/preview-change-journal.mjs";
import { accessToken, bucket } from "../../../../.github/actions/workspace-backend-preview/drain-receipt.test-utils.mjs";
import { changeFixture } from "./preview-change.test-utils.mjs";
import { queueRemovalFixture } from "./preview-queue-removal.test-utils.mjs";
import { closeSupersededApi, withdrawSupersededFrontend, retireSupersededQueue } from "./change-preview-head.mjs";

export const drainedForChange = async ({number=1,queueCount=previewQueueTopics.length,fixture=changeFixture()}={}) => {
  const {mock,suite,prepared}=fixture;
  suite.add(number+1,"a".repeat(40),null);
  return drainServingPreview({...await prepared(number),mock,suite},queueCount);
};

export async function drainServingPreview(current,queueCount=previewQueueTopics.length) {
  const {input}=current;
  assert.equal((await withdrawSupersededFrontend(input)).state,"frontend-withdrawn");
  assert.equal((await closeSupersededApi(input)).state,"api-closed");
  for (const topic of previewQueueTopics.slice(0,queueCount)) {
    assert.deepEqual(await retireSupersededQueue(input),{state:"enqueue-revoked",topic});
  }
  return current;
}

export function handoffFixture(current) {
  const {desired,input}=current;
  const journals=current.journals ?? queueRemovalFixture().journals;
  const ledgerHooks={};
  const hooks={};
  // A journey that wrote its own approval ledger keeps using it.
  const ledger=current.approvalLedger ?? approvalStorage({bucket,key:approvalRecordKey,hooks:ledgerHooks});
  if(!current.approvalLedger)ledger.put(approvalRecordBytes(current.ledger.approvals),current.ledger.generation);
  const key=previewChangeKey(desired.environment_id,desired.version.head_sha);
  const journal=journals.at(key);
  const changes=[];
  const approvals=[];
  const approvalWriterToken="synthetic-change-approval";
  const request = async (target,init)=>{
    const auth=init.headers?.Authorization;
    const url=new URL(target);
    if(auth==="Bearer "+accessToken){
      assert.equal(url.host,"storage.googleapis.com");
      if(init.method==="POST"){
        assert.equal(url.searchParams.get("name"),key);
        changes.push("journal");
      }
      const answer=await journals.request(target,init);
      return (await hooks.journal?.(url,init,answer))??answer;
    }
    const writer=auth==="Bearer "+approvalWriterToken;
    if(writer || auth==="Bearer "+input.approvalAccessToken){
      assert.equal(url.host,"storage.googleapis.com");
      const base="/storage/v1/b/"+bucket;
      if(url.pathname===base)return Response.json({name:bucket,projectNumber:"759037106024"});
      if(url.pathname===base+"/o/"+encodeURIComponent(approvalRecordKey)){
        assert.equal(init.method,"GET");
        return ledger.object(url);
      }
      assert.equal(init.method,"POST");
      assert.equal(url.pathname,"/upload"+base+"/o");
      assert.ok(journal.live && writer);
      changes.push("ledger");
      const response=await ledger.upload(url,init);
      return (await hooks.after?.(response))??response;
    }
    const answer=await hooks.during?.(url,init);
    return answer??input.request(target,init);
  };
  const authorizeHandoff=async function(permission){
    assert.equal(this,undefined);
    assert.ok(Object.isFrozen(permission));
    assert.equal(permission.previous_head_sha,current.previous.version.head_sha);
    assert.equal(permission.head_sha,desired.version.head_sha);
    approvals.push(permission);
    return hooks.authorize?hooks.authorize(permission):true;
  };
  const options={...input,request,approvalWriterToken,changeAccessToken:accessToken,authorizeHandoff};
  const readOnly={...options,authorizeHandoff:undefined,approvalWriterToken:undefined};
  return {current,options,readOnly,hooks,ledgerHooks,ledger,journal,journals,changes,approvals};
}

// A later protected dispatch must use its own approved decision about
// the now-current row. It cannot inherit the original review or its lease.
export async function freshChangeReader(scenario) {
  const { current, readOnly }=scenario;
  const { prepareDiscoveredApproval }=await import("../../../../.github/actions/workspace-backend-preview/approval-controller.mjs");
  const { run }=current;
  const previous=run.candidate.run;
  const runId=String(previous.id+12000);
  const next={ ...previous, id:Number(runId), head_sha:"e".repeat(40) };
  previous.status="completed";
  previous.conclusion="failure";
  const request=(input,init)=>{
    const url=new URL(input);
    if(url.host==="api.github.com" && url.pathname.includes("/actions/runs/"+runId) && !url.pathname.endsWith("/approvals")){
      return Response.json(next);
    }
    return readOnly.request(input,init);
  };
  run.lease.run_id=runId;
  const options={...readOnly,request,
    env:{ ...readOnly.env,GITHUB_RUN_ID:runId,GITHUB_SHA:next.head_sha,GITHUB_WORKFLOW_SHA:next.head_sha }};
  const approval=await prepareDiscoveredApproval(options);
  assert.equal(approval.state,"prepared");
  return {options:{...options,output:approval.output},review:()=>current.review(JSON.parse(approval.output).comment)};
}
