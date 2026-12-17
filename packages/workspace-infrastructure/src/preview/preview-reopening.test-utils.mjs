import assert from "node:assert/strict";
import { Redacted } from "effect";
import {
  previewAdmissionGrants,
  previewRolloutOrder,
} from "../../../workspace-cloud-run/src/preview-environment.mjs";
import { rolloutSource } from "../../../../.github/actions/workspace-backend-preview/changed-build.mjs";
import { verifiedServiceMove } from "../../../../.github/actions/workspace-backend-preview/service-rollout.mjs";
import { moveNextPreviewService } from "./move-preview-services.mjs";
import { publishedChange } from "./move-preview-services.test-utils.mjs";

export async function closedUpdate(current) {
  const scenario=await publishedChange(current);
  const {options,prior,mutations,hooks}=scenario;
  for(const role of previewRolloutOrder)assert.deepEqual(await moveNextPreviewService(options),{state:"service-updated",role});
  const sample=await verifiedServiceMove(rolloutSource(options));
  assert.ok(sample);
  const {stage}=sample;
  const {mock,run}=prior;
  const via=hooks.during;
  const decisions=[],writes=[],reads=[],actions={};
  hooks.during=async(url,init)=>{
    const event=await actions.during?.(url,init);
    if(event)return event;
    if(url.pathname.endsWith(":setIamPolicy")){
      const body=JSON.parse(init.body);
      writes.push({url,body});
      const answer=await actions.write?.(url,body);
      if(answer)return answer;
    }else if(!url.pathname.endsWith("__lease__.json"))reads.push(url);
    return via?.(url,init);
  };
  const entry=(id)=>mock.storage.objects.get(run.prefix+id+".json");
  const input=(step,generations=stage.generations)=>{
    const base={bindings:sample.evidence.next.bindings,generations,step,
      request:options.request,accessToken:Redacted.make(options.sandboxAccessToken),
      authorize:async (logicalId,owned,policies)=>{
        const held=await owned();
        decisions.push({logicalId,held,owned,policies});
        return held&&(actions.allow?await actions.allow(logicalId,owned,policies):true);
      }};
    if(step==="publishing")return {...base,queuePolicies:stage.foundation.queuePolicies};
    const grant=step==="api-access"?previewAdmissionGrants.api:previewAdmissionGrants.frontend;
    return {...base,policyEtag:stage.services.grants[grant.logicalId]};
  };
  mutations.length=0;
  return {...scenario,actions,writes,reads,decisions,input,entry,sample};
}

// A failed grant may be stranded at a creating row. Fork the same verified
// provider state for each independent fault without simulating a repair.
export function branchReopening(scenario){
  const {prior,hooks,decisions,reads,writes,actions,mutations}=scenario;
  const {mock}=prior;
  const maps=[mock.storage.objects,mock.running,mock.sandbox.queues.queuePolicies,mock.sandbox.queues.invokerPolicies];
  const baseline=structuredClone(maps);
  const original=hooks.during;
  return ()=>{
    for(const [index,map]of maps.entries()){
      map.clear();
      for(const [key,value]of structuredClone(baseline[index]))map.set(key,value);
    }
    hooks.during=original;
    mock.sandbox.queues.tasks.clear();
    for(const key of Object.keys(actions))delete actions[key];
    for(const list of [decisions,reads,writes,mutations])list.length=0;
    return scenario;
  };
}
