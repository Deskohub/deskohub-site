import assert from "node:assert/strict";
import * as Redacted from "effect/Redacted";
import { previewRecordPlan } from "@deskohub/workspace-cloud-run/preview-environment";
import { bindingFixture } from "./install-preview-binding.test-utils.mjs";
import { recordDeploymentWorld } from "./preview-record-deploy.test-utils.mjs";

// Exercise the installation and later checks on the same container, live
// policies and Alchemy rows. Retain the version of the row superseded by
// the grants so that reads of the pinned generation survive that change.
export async function recordForInstallation(previous=false) {
  const {mock,worlds:[first,other]}=await recordDeploymentWorld();
  const prior=[];
  if(previous){
    const [empty,services]=first.phases("dpl_PreviousRecord");
    await first.create([],[empty]);
    await first.create([empty],[services]);
    prior.push(services);
  }
  const [empty,services,frontend]=first.phases();
  const deployments=[...prior,empty];
  const stage=await first.create(prior,deployments);
  const { stateAccessToken }=first.proposal(deployments,stage);
  const { secret }=stage.records.at(-1);
  const id=previewRecordPlan(first.prNumber,deployments).records.at(-1).identity.logicalIds.secret;
  const key=first.prefix+id+".json";
  const pinned=structuredClone(first.rows.get(key));
  assert.equal(pinned.generation,secret.generation);
  const history={pinned};
  mock.storage.intercept(({url,method})=>{
    if(method==="GET"&&decodeURIComponent(url.pathname.split("/o/")[1]??"")===key&&
        url.searchParams.get("generation")===secret.generation&&
        first.rows.get(key)?.generation!==secret.generation&&history.pinned){
      return new Response(history.pinned.text,{headers:{"x-goog-generation":history.pinned.generation}});
    }
  });
  const sample=await bindingFixture(first.prNumber,undefined,{
    generation:secret.generation,desired:first.desired,deploymentId:first.id,
    reader:first.options.sandboxAccessToken,input:{request:first.request}
  });
  const provider=sample.input.request;
  const request=(url,init)=>new Headers(init.headers).get("authorization")==="Bearer "+Redacted.value(stateAccessToken)
    ? first.request(url,init)
    : provider(url,init);
  sample.input.request=request;
  sample.write.request=request;
  const {owned:_callerOwned,...read}=sample.input;
  const {owned:_writeOwned,...write}=sample.write;
  const install={installation:write,deployments,stage,stateAccessToken};
  const inspect={installation:read,deployments,stage};
  const gain=async next=>{
    const current=inspect.deployments;
    const following=[...prior,next];
    inspect.stage=await first.create(current,following);
    inspect.deployments=following;
    return inspect;
  };
  return {mock,first,other,history,key,prior,services,frontend,sample,install,inspect,gain};
}
