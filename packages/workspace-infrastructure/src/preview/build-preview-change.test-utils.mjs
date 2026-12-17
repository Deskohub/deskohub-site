import assert from "node:assert/strict";
import { previewQueueTopics } from "../../../workspace-cloud-run/src/preview-environment.mjs";
import { handoffPreviewApproval } from "../../../../.github/actions/workspace-backend-preview/preview-change-handoff.mjs";
import { accessToken, bucket } from "../../../../.github/actions/workspace-backend-preview/drain-receipt.test-utils.mjs";
import { rolloutProgressKey } from "../../../../.github/actions/workspace-backend-preview/rollout-progress-journal.mjs";
import { queueName } from "../../../../.github/actions/workspace-backend-preview/queue.test-utils.mjs";
import { drainedForChange, handoffFixture } from "./preview-change-handoff.test-utils.mjs";

export async function buildAfterChange(current) {
  const prior=current??await drainedForChange();
  const { previous, desired, suite, run, mock, input }=prior;
  // Real Run reads include the service etag needed to authorize the update.
  for(const {service} of mock.running.values()) service.etag??='"old-etag"';
  const scenario=handoffFixture(prior);
  assert.equal((await handoffPreviewApproval(scenario.options)).state,"change-approved");
  const hooks={}, proofs=[], writes=[], issued=[];
  const progressAccessToken="synthetic-progress-token";
  const progress=(step)=>scenario.journals.at(rolloutProgressKey(desired.environment_id,desired.version.head_sha,step));
  const options={
    ...scenario.readOnly,progressAccessToken,
    authorizeChangeBuild:async function(permission){
      assert.equal(this,undefined);
      assert.ok(Object.isFrozen(permission));
      proofs.push(permission);
      return hooks.approve?hooks.approve(permission):true;
    },
    request:async(target,init)=>{
      const url=new URL(target);
      const ans=await hooks.during?.(url,init);
      if(ans)return ans;
      if(init.headers?.Authorization==="Bearer "+progressAccessToken){
        assert.equal(url.host,"storage.googleapis.com");
        if(init.method==="POST"){
          assert.equal(url.pathname,"/upload/storage/v1/b/"+bucket+"/o");
          writes.push("progress");
        }
        const result=await scenario.journals.request(target,{...init,headers:{...init.headers,Authorization:"Bearer "+accessToken}});
        return (await hooks.progress?.(url,init,result))??result;
      }
      const build=init.method==="POST" && url.searchParams.get("name")===run.candidate.entry.name;
      if(build)writes.push("build");
      const response=await scenario.readOnly.request(target,init);
      return (build?await hooks.uploaded?.(response):undefined)??response;
    },
  };
  const publish=()=>suite.publish({requested:input.requested});
  const artifact={
    stageArtifact:async({claim,generation})=>{
      assert.equal(claim.head_sha,desired.version.head_sha);
      issued.push("stage");
      const fake={archive:"/synthetic/no-execution.tar",archiveDigest:"d".repeat(64)};
      return hooks.stage?hooks.stage(fake,generation):fake;
    },
    pushImage:async(payload)=>{
      issued.push("push");
      assert.deepEqual(payload.desired,desired);
      return hooks.push?hooks.push(publish):publish();
    },
  };
  const backlog=(pending)=>{
    const queue=queueName(previous,previewQueueTopics[0]);
    if(pending)mock.sandbox.queues.tasks.set(queue,{tasks:[{}]});
    else mock.sandbox.queues.tasks.delete(queue);
  };
  return {...scenario,prior,options,hooks,writes,issued,proofs,artifact,publish,progress,backlog,build:run.candidate.entry};
}

// Reset only the synthetic provider's data. Recreate both approvals and
// the handoff journal through their real protected operations each time.
export async function independentBuilds() {
  const prior=await drainedForChange();
  const {mock,suite,run,pr}=prior;
  const before=structuredClone(run.candidate.entry);
  const old=structuredClone(pr);
  const running=structuredClone(mock.running);
  const staged=structuredClone(mock.storage.objects);
  const restoreMap=(target,entries)=>{
    target.clear();
    for(const [key,value] of structuredClone(entries))target.set(key,value);
  };
  return async()=>{
    restoreMap(mock.running,running);
    restoreMap(mock.storage.objects,staged);
    Object.assign(pr,structuredClone(old));
    Object.assign(run.candidate.entry,structuredClone(before));
    delete suite.images[prior.desired.version.image_tag];
    run.lease.acquired=true;
    mock.sandbox.queues.tasks.clear();
    for(const key of Object.keys(prior.interventions))delete prior.interventions[key];
    return buildAfterChange(prior);
  };
}
