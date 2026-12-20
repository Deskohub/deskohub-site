import assert from "node:assert/strict";
import { previewAdmissionGrants } from "../../../workspace-cloud-run/src/preview-environment.mjs";
import {closedUpdate,branchReopening} from "./preview-reopening.test-utils.mjs";
import {serveFrontend} from "./preview-frontend.test-utils.ts";

// Probe the actual simulated deployment through both handlers. The
// outgoing deployment uses its original name and can never answer here.
export function readmission(scenario) {
  const {prior,actions,sample,live,entry,writes,reads,mutations}=scenario;
  const {evidence}=sample;
  const {desired}=prior;
  const {rollout}=evidence.next.bindings;
  const decisions=[],expiry=[],probes=[],events=[];
  const now={};
  actions.write=async (url,body)=>{
    events.push("policy");
    return now.write?.(url,body);
  };
  actions.during=async(url,init)=>{
    if(url.hostname==="storage.googleapis.com" && init.method==="POST"){
      const name=url.searchParams.get("name");
      if(name?.startsWith("preview-rollouts/"))events.push("record");
    }
    return now.during?.(url,init);
  };
  const sendFrontend=async(url,init)=>{
    const frontend=serveFrontend(Number(desired.resources.pr_number),rollout.head_sha,
      live("api").revision,rollout.deployment_id,scenario.runtime);
    probes.push({matches:url===frontend.url,method:init.method,headers:Array.from(new Headers(init.headers).keys())});
    events.push("probe");
    try {
      assert.equal(url,frontend.url);
      assert.ok(entry(previewAdmissionGrants.frontend.logicalId));
      if(now.probe)return await now.probe(url,init,frontend);
      return await frontend.sendFrontend(url,init);
    }finally{await frontend.dispose();}
  };
  const readonly={...scenario.options,sendFrontend,verifyPreviousAccessExpired:async function(permission){
    assert.equal(this,undefined);
    assert.ok(Object.isFrozen(permission));
    expiry.push(permission);
    return now.expired ? await now.expired(permission):true;
  }};
  const options={...readonly,authorizeReopening:async function(permission){
    assert.equal(this,undefined);
    assert.ok(Object.isFrozen(permission));
    decisions.push(permission);
    return now.allow?await now.allow(permission):true;
  }};
  mutations.length=writes.length=reads.length=0;
  return {...scenario,now,readonly,options,probes,decisions,expiry,events};
}

export const afterMoves=async(current)=>readmission(await closedUpdate(current));
export const independentReopenings=async(through,current)=>{
  const base=await closedUpdate(current);
  const {reopenUpdatedPreview}=await import("./reopen-updated-preview.mjs");
  const stages=["api-access","frontend-access","publishing"];
  const first=readmission(base);
  for (const step of stages.slice(0,stages.indexOf(through)+1)) {
    assert.deepEqual(await reopenUpdatedPreview(first.options),{state:"access-restored",step});
  }
  const reset=branchReopening(base);
  const {progress}=base;
  const later=["api","api-access","frontend-access","publishing"].map(step=>progress(step));
  const baseline=structuredClone(later);
  const prior=structuredClone(base.prior.pr);
  const original=structuredClone(base.journal);
  return ()=>{
    for(const [index,entry]of later.entries()){
      for(const field of Object.keys(entry))delete entry[field];
      Object.assign(entry,structuredClone(baseline[index]));
    }
    Object.assign(base.journal,structuredClone(original));
    Object.assign(base.prior.pr,structuredClone(prior));
    base.prior.run.lease.acquired=true;
    for(const field of Object.keys(base.prior.interventions))delete base.prior.interventions[field];
    return readmission(reset());
  };
};
