import assert from "node:assert/strict";
import { repository } from "../../../../.github/actions/workspace-backend-preview/target.mjs";
import { statusFixture, statusToken, statusesUrl } from "../../../../.github/actions/workspace-backend-preview/preview-commit-status.test-utils.mjs";
import { activeRun } from "./verify-preview-e2e-run.test-utils.mjs";
import { verifyPreviewE2ERun } from "./verify-preview-e2e-run.mjs";
import { dispatchFixture } from "./dispatch-preview-e2e.test-utils.mjs";

export function attachStatusPublisher(f,controller) {
  const { dispatchToken, authorizeDispatch, ...options } = f.options;
  const { posts, calls, state, hooks, writeInput: {request:statusRequest} } = statusFixture();
  const sha=f.pr.head.sha;
  const root="https://api.github.com/repos/"+repository+"/";
  state.statuses=[];
  const decisions=[];
  const decisionsForStatus={};
  const authorizeStatus=async permission=>{
    assert.equal(Object.isFrozen(permission),true);
    decisions.push(permission);
    return decisionsForStatus.allow ? await decisionsForStatus.allow(permission,decisions.length) : true;
  };
  const env = {...options.env,GITHUB_RUN_ID:String(controller.id)};
  f.sample.run.lease.run_id=env.GITHUB_RUN_ID;
  f.sample.run.lease.run_attempt="1";
  const request = async (target,init)=>{
    const url=new URL(target);
    if(url.href===root+"commits/"+sha+"/statuses?per_page=100") {
      assert.equal(init.headers.Authorization,"Bearer "+options.credentials.GH_TOKEN);
      return statusRequest(statusesUrl,init);
    }
    if(init.headers?.Authorization==="Bearer "+statusToken) {
      assert.equal(url.href,root+"statuses/"+sha);
      assert.equal(init.method,"POST");
      return statusRequest(target,init);
    }
    if(url.hostname==="api.github.com" && url.pathname.split("/actions/runs/")[1]?.split("/")[0] === String(controller.id) &&
        !url.pathname.endsWith("/approvals")){
      assert.equal(init.method ?? "GET","GET");
      return Response.json(controller);
    }
    return options.request(target,init);
  };
  return {...f, activeController:controller, writer:{...options,env,request,statusToken,authorizeStatus},
    decisionsForStatus, status:{posts,calls,state,hooks,decisions}};
}

export async function publishFixture(result="success", coverage, journal) {
  if(result==="label"){
    const f=await dispatchFixture(coverage);
    f.pr.body="## E2E flows\n- none\n";
    f.pr.labels=[{name:"workspace-preview"}];
    return attachStatusPublisher(f, f.sample.run.candidate.run);
  }
  const f=await activeRun(coverage, journal);
  assert.deepEqual(await verifyPreviewE2ERun(f.verify),f.expected());
  const {run,jobs}=f.history.records.at(-1);
  assert.equal(jobs[0].name,"Verify Workspace preview E2E "+f.expected().proof);
  if(result!=="running"){
    run.status="completed";run.conclusion=result;
    if(result==="failure") {
      jobs.pop();
      jobs.at(-1).conclusion="failure";
    }
    for(const job of jobs) {
      job.started_at=run.run_started_at;
      job.completed_at=run.updated_at;
    }
  }
  return attachStatusPublisher(f, {...f.controller, id:f.controller.id+700, status:"in_progress",conclusion:null});
}
