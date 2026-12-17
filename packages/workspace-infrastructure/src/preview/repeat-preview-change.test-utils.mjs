import { changeFixture } from "./preview-change.test-utils.mjs";

// A real second dispatch uses a new run and an independent reviewer decision.
// Share the provider, approval ledger, build slot and all immutable journals.
export async function anotherChange(stage, head="c".repeat(40), deploymentId) {
  const {prior,options,old,journals}=stage;
  const {mock,suite,desired,run}=prior;
  const {candidate,lease}=run;
  const next={ ...candidate.run,id:candidate.run.id+12000,head_sha:"e".repeat(40) };
  candidate.run.status="completed";
  candidate.run.conclusion="success";
  const request=(input,init)=>{
    const url=new URL(input);
    if(url.hostname==="api.github.com" && url.pathname.includes("/actions/runs/"+next.id) && !url.pathname.endsWith("/approvals")){
      return Response.json(next);
    }
    return options.request(input,init);
  };
  lease.run_id=String(next.id);
  const env={ ...options.env,GITHUB_RUN_ID:lease.run_id,GITHUB_SHA:next.head_sha,GITHUB_WORKFLOW_SHA:next.head_sha };
  const continuation={...run,desired,candidate:{...candidate,run:next},options:{...options,env,request}};
  const current=await changeFixture({mock,suite}).change(continuation,head,deploymentId);
  return {...current,mock,suite,old,journals};
}
