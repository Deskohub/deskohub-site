import assert from "node:assert/strict";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { previewCallbackOriginFingerprint, previewServiceLogicalIds } from "../../../workspace-cloud-run/src/preview-environment.mjs";
import { copyChange, inspectChangeStage } from "../../../../.github/actions/workspace-backend-preview/preview-change-controller.mjs";
import { approvedRollout } from "../../../../.github/actions/workspace-backend-preview/queue-retirement-inventory.mjs";
import { drainedForChange } from "./preview-change-handoff.test-utils.mjs";
import { syntheticDoneOperation, syntheticReadyService } from "./preview-initial-services.test-utils.ts";
import { previewInitialServices } from "./preview-initial-services.ts";

export async function changing(number=1) {
  const current = await drainedForChange({number});
  const { desired, input, mock, run, decision }=current;
  const { target, stage, review } = await inspectChangeStage(copyChange(input));
  const previous=target.bindings;
  const next={approval:decision.approval,database:previous.database,
    callback:{originDigest:previewCallbackOriginFingerprint(review.change.nextBinding.deployment_origin)},
    rollout:approvedRollout(desired,{generation:"967128"},decision.approval,"sha256:"+"d".repeat(64))};
  const contracts=await Effect.runPromise(previewInitialServices(next));
  const rows=mock.storage.objects;
  const row=(id)=>rows.get(run.prefix+id+".json");
  const calls=[];
  const hooks={};
  const live={};
  const services={};
  for (const contract of contracts) {
    const name=contract.readUrl.slice("https://run.googleapis.com/v2/".length);
    const {service}=mock.running.get(name);
    service.etag='"original-etag"';
    live[contract.role]=service;
    services[contract.role]=contract;
  }

  const request = async (target,init) => {
    const url=new URL(target);
    const {method}=init;
    const event={url,method};
    calls.push(event);
    const answer=await hooks.during?.(url,init);
    if(answer)return answer;
    if(method==="PATCH"){
      assert.equal(url.host,"run.googleapis.com");
      const contract = contracts.find((item)=>item.readUrl===url.origin+url.pathname);
      assert.ok(contract);
      const {role}=contract;
      const service=live[role];
      const body=JSON.parse(init.body);
      if(body.etag!==service.etag)return new Response(null,{status:412});
      const nextState={...syntheticReadyService(contract),uid:service.uid,createTime:service.createTime,
        generation:"2",observedGeneration:"2",etag:'"new-etag"'};
      live[role]=nextState;
      mock.running.get(service.name).service=nextState;
      event.body=body;
      const done=syntheticDoneOperation(contract);
      done.response.generation=nextState.generation;
      return (await hooks.patched?.(contract,nextState,done))??Response.json(done);
    }
    return input.request(target,init);
  };
  const proposal = (role,generations=stage.generations) =>{
    const {uid,createTime,generation,etag}=live[role];
    const account=JSON.parse(row(previewServiceLogicalIds[role]).text).attr.serviceAccountUniqueId;
    return {
      accessToken:Redacted.make(input.sandboxAccessToken), request, previous, next, role,
      generations, service:{uid,createTime,generation,etag}, runtimeUniqueId:account,
      authorize:async (owned)=>hooks.authorize?hooks.authorize(owned):true,
      recheck:async (owned)=>hooks.recheck?hooks.recheck(owned):true,
    };
  };
  return {current,requests:calls,stage,previous,next,proposal,services,live,row,hooks};
}

// Reset only the synthetic maps between independent failure scenarios.
// Each case still runs the installed Alchemy plan, lease and apply.
export async function independentChanges() {
  const box=await changing();
  const { current:{mock}, services,live,row,requests,hooks,proposal }=box;
  const before=structuredClone(mock.storage.objects);
  const running=structuredClone(mock.running);
  const id=previewServiceLogicalIds["tasks-worker"];
  return () => {
    for(const key of Object.keys(hooks))delete hooks[key];
    mock.storage.objects.clear();
    for(const [key,value] of structuredClone(before))mock.storage.objects.set(key,value);
    for(const [key,value] of structuredClone(running)) mock.running.set(key,value);
    for(const [role,contract] of Object.entries(services)){
      live[role]=mock.running.get(contract.readUrl.slice("https://run.googleapis.com/v2/".length)).service;
    }
    const input=proposal("tasks-worker");
    requests.length=0;
    const setRow=(mutate,logicalId=id)=>{
      const object=row(logicalId);
      const data=JSON.parse(object.text);
      mutate(data);
      object.text=JSON.stringify(data);
    };
    return {
      ...box,id,input,setRow,
      service:live["tasks-worker"],status:()=>JSON.parse(row(id).text).status,
      attempted:()=>requests.filter(item=>item.method==="PATCH").length,
      mutations:()=>requests.filter(({method,url})=>method!=="GET"&&
        (url.host!=="storage.googleapis.com"||
          !(url.searchParams.get("name")??url.pathname).endsWith("__lease__.json"))),
    };
  };
}
