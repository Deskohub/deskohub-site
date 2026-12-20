import { accessToken as fixtureToken } from "../../../../.github/actions/workspace-backend-preview/drain-receipt.test-utils.mjs";
import assert from "node:assert/strict";
import {
  approvalRecordBytes, approvalRecordKey,
} from "../../../../.github/actions/workspace-backend-preview/approval-record.mjs";
import {approvalStorage} from "../../../../.github/actions/workspace-backend-preview/approval-storage.test-utils.mjs";
import {retireNextPreviewDeployment} from "../../../../.github/actions/workspace-backend-preview/deployment-retirement-controller.mjs";
import {projectId,teamId} from "../../../../.github/actions/workspace-backend-preview/target.mjs";
import {previewEnvironmentState} from "../../../workspace-cloud-run/src/preview-environment.mjs";
import {closedFrontend} from "./preview-deployment-retirement.test-utils.mjs";
import {queueRemovalFixture} from "./preview-queue-removal.test-utils.mjs";

export async function finishedFrontend(input){
  const closed=await closedFrontend(input);
  const {options,earlier,approved}=closed;
  for(const id of [earlier,approved]){
    assert.deepEqual(await retireNextPreviewDeployment(options), {state:"deployment-removed",deployment_id:id});
  }
  return closed;
}

// Each simulation starts from the same closed, isolated provider inventory
// and creates its own ledger, release history and independent stop evidence.
// `original` instead passes the ledger and journal bucket a real
// publication wrote, kept by reference.
export function releaseFixture(closed, original = {}) {
  const {options,current,snapshot,scope}=closed;
  const {approval}=scope;
  const {desired}=current;
  const {bucket}=previewEnvironmentState;
  const hooks={};
  const ledgerHooks={};
  const ledger=original.ledger ?? approvalStorage({bucket,key:approvalRecordKey,hooks:ledgerHooks});
  if(!original.ledger){
    const sibling={...approval, pr_number:"3972",head_ref:"feat/other-preview",vercel_deployment_id:"dpl_otherpreview",
      neon_branch_id:"br-other-preview"};
    ledger.put(approvalRecordBytes([sibling, ...snapshot.record.approvals]),snapshot.record.generation);
  }
  const journals=original.journals ?? queueRemovalFixture().journals;
  const approvalReleaseAccessToken="synthetic-release-journal";
  const approvalRetirementAccessToken="synthetic-release-writer";
  const releaseKey="preview-approval-releases/v1/"+desired.environment_id+".json";
  const seal=journals.at(releaseKey);
  const changes=[];
  const permissions=[];
  const readSettings=[];
  const external=[];
  const {approvalAccessToken}=options;
  async function request(input,init){
    const url=new URL(input);
    const auth=init.headers?.Authorization;
    if(auth==="Bearer "+approvalReleaseAccessToken){
      assert.equal(url.host,"storage.googleapis.com");
      if(init.method==="POST"){
        assert.equal(url.searchParams.get("name"),releaseKey);
        changes.push("seal");
      }
      const result=await journals.request(input,{...init,headers:{...init.headers,Authorization:"Bearer "+fixtureToken}});
      return (await hooks.seal?.(url,init,result))??result;
    }
    const write=auth==="Bearer "+approvalRetirementAccessToken;
    if(write || auth==="Bearer "+approvalAccessToken){
      const base="/storage/v1/b/"+bucket;
      assert.equal(url.host,"storage.googleapis.com");
      if(url.pathname===base)return Response.json({name:bucket,projectNumber:"759037106024"});
      if(url.pathname===base+"/o/"+encodeURIComponent(approvalRecordKey)){
        assert.equal(init.method,"GET");
        return ledger.object(url);
      }
      assert.equal(url.pathname,"/upload"+base+"/o");
      assert.equal(init.method,"POST");
      assert.ok(seal.live && write);
      changes.push("approval");
      const result=await ledger.upload(url,init);
      return (await hooks.changed?.(result))??result;
    }
    const reply=await hooks.during?.(url,init);
    if(reply)return reply;
    return options.request(input,init);
  }
  const state={
    team_id:teamId,project_id:projectId,head_ref:approval.head_ref,complete:true,entries:[],
  };
  const readBranchSettings=async function(target){
    assert.equal(this,undefined);
    assert.ok(Object.isFrozen(target));
    assert.equal(target.head_ref,approval.head_ref);
    assert.equal(target.project_id, projectId);
    assert.equal(target.team_id,teamId);
    readSettings.push(target);
    return hooks.settings?hooks.settings(target):structuredClone(state);
  };
  const verifyExternalCleanup=async function(permission){
    assert.equal(this,undefined);
    assert.ok(Object.isFrozen(permission));
    assert.equal(permission.environment_id,desired.environment_id);
    external.push(permission);
    return hooks.external?hooks.external(permission):true;
  };
  const authorizeApprovalRelease=async function(permission){
    assert.equal(this,undefined);
    assert.ok(Object.isFrozen(permission));
    assert.equal(permission.environment_id,desired.environment_id);
    assert.equal(permission.head_sha,approval.head_sha);
    assert.equal(permission.deployment_id,approval.vercel_deployment_id);
    assert.equal(permission.closed_at,current.pr.closed_at);
    permissions.push(permission);
    return hooks.authorize?hooks.authorize(permission):true;
  };
  const input={...options,request,approvalRetirementAccessToken,approvalReleaseAccessToken,
    authorizeApprovalRelease,verifyExternalCleanup,readBranchSettings};
  return {closed,options:input,scope,hooks,ledgerHooks,ledger,seal,permissions,changes,readSettings,external,state};
}
