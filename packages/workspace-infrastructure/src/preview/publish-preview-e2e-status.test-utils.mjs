import assert from "node:assert/strict";
import { previewEnvironmentState } from "../../../workspace-cloud-run/src/preview-environment.mjs";
import { approvalRecordKey, approvalRecordBytes, readPreviewApprovalRecord } from "../../../../.github/actions/workspace-backend-preview/approval-record.mjs";
import { approvalStorage } from "../../../../.github/actions/workspace-backend-preview/approval-storage.test-utils.mjs";
import { accessToken } from "../../../../.github/actions/workspace-backend-preview/drain-receipt.test-utils.mjs";
import { repository } from "../../../../.github/actions/workspace-backend-preview/target.mjs";
import { statusFixture, statusToken, statusesUrl } from "../../../../.github/actions/workspace-backend-preview/preview-commit-status.test-utils.mjs";
import { activeRun } from "./verify-preview-e2e-run.test-utils.mjs";
import { verifyPreviewE2ERun } from "./verify-preview-e2e-run.mjs";
import { dispatchFixture } from "./dispatch-preview-e2e.test-utils.mjs";

// A later status run may reuse an earlier migration only after GitHub
// confirms that the protected controller which performed it succeeded.
export function afterStatusController(f) {
  const prior = f.activeController;
  f.controllers.set(String(prior.id), { ...prior, status: "completed", conclusion: "success" });
  return attachStatusPublisher(f, { ...prior, id: prior.id + 1 });
}

export function attachStatusPublisher(f,controller) {
  const { dispatchToken, authorizeDispatch, ...options } = f.options;
  const { posts, calls, state, hooks, writeInput: {request:statusRequest} } = statusFixture();
  const sha=f.pr.head.sha;
  const root="https://api.github.com/repos/"+repository+"/";
  const statusJournalToken = "synthetic-status-journal";
  const intents = () => f.journalStore.uploads().filter(({ url }) =>
    url.searchParams.get("name")?.startsWith("preview-e2e-statuses/v1/"));
  const receipts = () => f.journalStore.uploads().filter(({ url }) =>
    url.searchParams.get("name")?.startsWith("preview-e2e-status-receipts/v1/"));
  const intent = () => JSON.parse(new TextDecoder().decode(intents()[0].bytes));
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
    if (init.headers?.Authorization === "Bearer " + statusJournalToken) {
      assert.equal(url.host, "storage.googleapis.com");
      const key = url.searchParams.get("prefix") ?? url.searchParams.get("name") ??
        decodeURIComponent(url.pathname.split("/o/")[1] ?? "");
      const receipt = key.startsWith("preview-e2e-status-receipts/v1/");
      if (key) assert.ok(receipt || key.startsWith("preview-e2e-statuses/v1/"));
      if (receipt && init.method === "POST") {
        const response = await hooks.beforeReceipt?.(key);
        if (response) return response;
      }
      const answer = await f.journalStore.request(target, {
        ...init, headers: { ...init.headers, Authorization: "Bearer " + accessToken },
      });
      if (init.method === "POST") {
        const stored = receipt ? hooks.receipt : hooks.stored;
        return await stored?.(key, f.journalStore.at(key)) ?? answer;
      }
      return await hooks.intentRead?.(url) ?? answer;
    }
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
  return {...f, activeController:controller, writer:{...options,env,request,statusToken,statusJournalToken,authorizeStatus},
    decisionsForStatus, status:{posts,calls,state,hooks,decisions,intents,intent,receipts}};
}

// Feed the same versioned approval store to live checks and pinned history
// reads. Only the sibling's row may change without invalidating this run.
export async function changeOtherApproval(fixture, interruption) {
  const { writer, sample } = fixture;
  const before = await readPreviewApprovalRecord({ request: writer.request, accessToken: writer.approvalAccessToken });
  assert.equal(before.generation, fixture.record().entry.approval_generation);
  assert.equal(before.approvals.length, 1);
  const [own] = before.approvals;
  const sibling = {
    ...own, pr_number: "222", head_ref: "synthetic-sibling", head_sha: "b".repeat(40),
    vercel_deployment_id: "dpl_syntheticsibling", neon_branch_id: "br-synthetic-sibling",
  };
  const ledger = approvalStorage({ bucket: previewEnvironmentState.bucket, key: approvalRecordKey });
  const put = (rows, generation) => {
    const bytes = approvalRecordBytes(rows);
    assert.ok(bytes);
    return ledger.put(bytes, generation);
  };
  put([own], before.generation);
  if (interruption === "removed") put([sibling]);
  if (interruption === "replaced") put([{ ...own, vercel_deployment_id: "dpl_otherdeployment" }]);
  const after = put([own, sibling]);
  if (interruption === "unreadable") ledger.versions[0].state = "soft-deleted";
  const prior = sample.hooks.read;
  sample.hooks.read = (url, init) => {
    if (url.hostname === "storage.googleapis.com") {
      if (url.pathname.endsWith("/o/" + encodeURIComponent(approvalRecordKey))) return ledger.object(url);
      if (url.searchParams.get("prefix") === approvalRecordKey) return ledger.listing(url);
    }
    return prior?.(url, init);
  };
  return { ledger, after };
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
