import assert from "node:assert/strict";
import * as Redacted from "effect/Redacted";
import { previewRecordPlan, previewRecordRemoval } from "@deskohub/workspace-cloud-run/preview-environment";
import { deleteDrainedDeploymentSecret } from "../../../../.github/actions/workspace-backend-preview/secret-deletion.mjs";
import { markedDeploymentSecret } from "../../../../.github/actions/workspace-backend-preview/environment-secret.mjs";
import { installPreviewRecordVersion, verifyPreviewRecordVersion } from "./preview-record-installation.mjs";
import { applyPreviewRecordRemoval } from "./preview-record-retirement.ts";
import { recordForInstallation } from "./preview-record-installation.test-utils.mjs";

// A record created and installed by the preceding steps. All policy reads,
// row changes, leases and markers use those same worlds and generations.
export async function publishedRecord() {
  const operation=await recordForInstallation();
  const {mock,first,install,inspect,gain,services,frontend,sample}=operation;
  const {desired}=first;
  const installed=await installPreviewRecordVersion(install);
  assert.equal(installed.state,"binding-confirmed");
  await gain(services);
  await gain(frontend);
  assert.deepEqual(await verifyPreviewRecordVersion(inspect),installed);
  const receipts={stage:inspect.stage,deployments:inspect.deployments};
  const {identity}=previewRecordPlan(first.prNumber,inspect.deployments).records[0];
  const parent="projects/"+desired.resources.project+"/secrets/"+identity.secretId;
  const version=sample.provider.versions[0];
  const versionPin={version:"1",createTime:version.createTime,etag:version.etag};
  const {accessToken,stateAccessToken,request}=first.proposal([frontend],receipts.stage);
  const actions=[];
  const hooks={};
  const deleted=[];
  const requestDeletion=async (input,init)=>{
    const url=new URL(input);
    const path=decodeURIComponent(url.pathname);
    if(url.hostname==="secretmanager.googleapis.com"){
      if(path==="/v1/"+parent+"/versions")return Response.json({versions:sample.provider.versions});
      if(path==="/v1/"+parent+"/versions/1")return Response.json(sample.provider.versions[0]);
      if(init.method==="DELETE"){
        assert.equal(path,"/v1/"+parent);
        assert.equal(url.searchParams.get("etag"),receipts.stage.records[0].secret.etag);
        deleted.push(identity.secretId);
        mock.resources.delete(parent);
        mock.resources.delete(identity.name);
        mock.sandbox.secrets.delete(identity.name);
        if(hooks.lostDelete)throw new Error("reply lost");
        return Response.json({});
      }
    }
    return first.request(input,init);
  };
  const proposal=remove=>{
    const {secret}=receipts.stage.records[0];
    const next = receipts.stage.records[1]?.secret;
    const common={prNumber:first.prNumber,accessToken,stateAccessToken,request,
      generations:receipts.stage.generations,deployments:receipts.deployments,remove,
      ...(next ? {replacement: {
        deploymentId:receipts.stage.records[1].deploymentId,
        accessToken:Redacted.make(first.options.sandboxAccessToken),
        createTime:next.createTime,etag:next.etag,policyEtag:next.policyEtag,
      }} : {})};
    const authorize=async owned=>{
      assert.ok(await owned());
      assert.ok(first.rows.has(first.lease));
      const {retired}=previewRecordRemoval(first.prNumber,receipts.deployments,remove);
      for(const id of retired)assert.equal(JSON.parse(first.rows.get(first.prefix+id+".json").text).status,"deleting");
      actions.push(remove);
      return hooks.authorize?hooks.authorize(owned):true;
    };
    if(remove!=="container")return {...common,policyEtag:secret.policyEtag,authorize};
    return {...common,secretEtag:secret.etag,deleteContainer:async owned=>{
      const read={desired,accessToken:first.options.sandboxAccessToken,request:requestDeletion};
      const current=await (await markedDeploymentSecret(read,first.id))();
      return deleteDrainedDeploymentSecret({...read,owned,deploymentId:first.id,
        secret:{generation:current.generation,createTime:secret.createTime,etag:secret.etag},
        version:versionPin,policyEtag:secret.policyEtag,authorize:()=>authorize(owned)});
    }};
  };
  const retire=async remove=>{
    const proposalInput=proposal(remove);
    const {after}=previewRecordRemoval(first.prNumber,receipts.deployments,remove);
    const answer=await applyPreviewRecordRemoval(proposalInput);
    assert.ok(answer,"record retirement "+remove);
    const deployments=after.records.map(({deploymentId,phase})=>({deploymentId,phase}));
    const stage=await first.inspect(deployments);
    assert.ok(stage);
    assert.deepEqual(answer.generations,stage.generations);
    assert.deepEqual(stage.accounts,receipts.stage.accounts);
    if(remove!=="container")assert.equal(answer.policyEtag,stage.records[0].secret.policyEtag);
    assert.equal(first.rows.has(first.lease),false);
    Object.assign(receipts,{deployments,stage});
    return proposalInput;
  };
  return {...operation,receipts,identity,hooks,deleted,actions,retire,proposal};
}
