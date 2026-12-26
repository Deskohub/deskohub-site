import { runtimeDelivery } from "./preview-frontend.test-utils.ts";
import assert from "node:assert/strict";
import { prepareBuildReceipt } from "../../../../.github/actions/workspace-backend-preview/build-receipt.mjs";
import { receiptForJob } from "./preview-build-jobs.test-utils.mjs";
import * as Effect from "effect/Effect";
import { previewEnvironmentSecretId, previewRolloutOrder, previewServiceLogicalIds } from "../../../workspace-cloud-run/src/preview-environment.mjs";
import { publishChangedBuild } from "../../../../.github/actions/workspace-backend-preview/build-publication.mjs";
import { createChangedBuildController } from "../../../../.github/actions/workspace-backend-preview/changed-build-controller.mjs";
import { approvedRollout } from "../../../../.github/actions/workspace-backend-preview/queue-retirement-inventory.mjs";
import { buildAfterChange } from "./build-preview-change.test-utils.mjs";
import { syntheticDoneOperation, syntheticReadyService } from "./preview-initial-services.test-utils.ts";
import { previewInitialServices } from "./preview-initial-services.ts";

// Exercise the earlier protected operations against their own synthetic
// providers. A patch keeps all previous revisions in the same region.
export async function publishedChange(current) {
  const scenario=await buildAfterChange(current);
  const {options,prior,artifact,build,journal}=scenario;
  const claimed = await createChangedBuildController(options).claim();
  assert.equal(claimed.state, "claimed", claimed.reason);
  const handoff = prepareBuildReceipt(claimed, "changed");
  const receive = () => receiptForJob(handoff, "changed", options, prior.desired);
  const gate = await createChangedBuildController(options).beforeBuild(receive());
  assert.equal(gate.state, "verified", gate.reason);
  const result = await publishChangedBuild({ ...options, receipt: receive(), ...artifact });
  assert.equal(result.state,"published");
  const { desired, decision }=prior;
  const approval=decision.approval;
  const entry=JSON.parse(new TextDecoder().decode(journal.live.bytes));
  const next={approval,rollout:approvedRollout(desired,build,approval,result.digest),
    callback:{originDigest:entry.callback_origin_digest},database:{
    secretId:previewEnvironmentSecretId(desired.environment_id,"database"),version:"1",
    endpoint:entry.writer_endpoint,
    neonProjectId:approval.neon_project_id,neonBranchId:approval.neon_branch_id,
  }};
  const services=await Effect.runPromise(previewInitialServices(next));
  return moving(scenario,services,next);
}

function moving(scenario,contracts,next) {
  const {options:source,prior}=scenario;
  const {run,mock}=prior;
  const {running,storage}=mock;
  const hooks={}, patches=[], permissions=[], mutations=[];
  const old=new Map(prior.old);
  const urlOf=role=>contracts.find(item=>item.role===role).readUrl;
  const name=role=>new URL(urlOf(role)).pathname.slice(4);
  const live=role=>running.get(name(role));
  const row=role=>storage.objects.get(run.prefix+previewServiceLogicalIds[role]+".json");
  const request = async (target,init) => {
    const url=new URL(target);
    const method=init.method;
    const event=await hooks.during?.(url,init);
    if(event)return event;
    if(url.hostname==="storage.googleapis.com" && method==="POST"){
      const key=url.searchParams.get("name");
      if(key?.startsWith(run.prefix)&&!key.endsWith("__lease__.json")) mutations.push(key);
    }
    const resource=url.pathname.slice(4);
    if(url.hostname==="run.googleapis.com"&&method==="GET"){
      if(old.has(resource))return Response.json(old.get(resource));
      if(resource.endsWith("/services/-/revisions")){
        const live=Array.from(running.values(),({revision})=>revision);
        return Response.json({revisions:[...old.values(),...live].map(({name,labels})=>({name,labels}))});
      }
    }
    if(method==="PATCH"){
      assert.equal(url.host,"run.googleapis.com");
      const contract=contracts.find(item=>item.readUrl===url.origin+url.pathname);
      const role=contract.role;
      const bound=live(role);
      const {service,revision}=bound;
      const body=JSON.parse(init.body);
      patches.push({role,body});
      if(service.etag!==body.etag)return new Response(null,{status:412});
      const generation=String(Number(service.generation)+1);
      const updated={...syntheticReadyService(contract),uid:service.uid,createTime:service.createTime,
        generation,observedGeneration:generation,etag:'"revision-'+generation+'"'};
      old.set(revision.name,revision);
      bound.service=updated;
      bound.revision={...revision,...updated.template,labels:updated.template.labels,name:updated.latestReadyRevision};
      const done=syntheticDoneOperation(contract);
      done.response.generation=updated.generation;
      return (await hooks.patched?.(role,updated,done))??Response.json(done);
    }
    return source.request(target,init);
  };
  const runtime=runtimeDelivery(mock.recordVersions);
  const options={...source,request,acceptRuntimeBinding:runtime.accept,authorizeServiceChange:async function(permission){
    assert.equal(this,undefined);
    assert.ok(Object.isFrozen(permission));
    assert.ok(previewRolloutOrder.includes(permission.role));
    permissions.push(permission);
    return hooks.approve?hooks.approve(permission):true;
  }};
  return {...scenario,source,options,next,live,row,hooks,patches,permissions,mutations,old,contracts,runtime};
}

// Restore mutable fake provider data between cases. Each run still goes
// through the installed planner, checkpoint store and Run provider.
export async function independentMoves(){
  const scenario=await publishedChange();
  const {prior,old,patches,permissions,hooks,mutations,progress,build,journal,writes}=scenario;
  const {mock,suite,pr,run}=prior;
  const maps=[mock.storage.objects,mock.running];
  const baseline=structuredClone(maps);
  const sealed=[journal,build,progress("image"),...previewRolloutOrder.map(step=>progress(step))];
  const records=structuredClone(sealed);
  const original=structuredClone(pr);
  const images=structuredClone(suite.images);
  return ()=>{
    for(const [index,map]of maps.entries()){
      map.clear();
      for(const [key,value]of structuredClone(baseline[index]))map.set(key,value);
    }
    for(const [index,item]of sealed.entries()){
      for(const key of Object.keys(item))delete item[key];
      Object.assign(item,structuredClone(records[index]));
    }
    for(const key of Object.keys(suite.images))delete suite.images[key];
    Object.assign(suite.images,structuredClone(images));
    Object.assign(pr,structuredClone(original));
    old.clear();
    for(const key of Object.keys(hooks))delete hooks[key];
    for(const key of Object.keys(prior.interventions))delete prior.interventions[key];
    run.lease.acquired=true;
    mock.sandbox.queues.tasks.clear();
    for(const list of [patches,mutations,permissions,writes])list.length=0;
    return scenario;
  };
}
