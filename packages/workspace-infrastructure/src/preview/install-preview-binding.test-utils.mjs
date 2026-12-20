import assert from "node:assert/strict";
import { previewCallbackOriginFingerprint, previewEnvironmentSecretId } from "../../../workspace-cloud-run/src/preview-environment.mjs";
import { deploymentSecretWorld } from "../../../../.github/actions/workspace-backend-preview/deployment-secret.test-utils.mjs";
import { accessToken, timedRecordWorld } from "../../../../.github/actions/workspace-backend-preview/drain-receipt.test-utils.mjs";
import { deploymentBindingKey } from "../../../../.github/actions/workspace-backend-preview/deployment-binding-journal.mjs";
import { approvedRollout } from "../../../../.github/actions/workspace-backend-preview/queue-retirement-inventory.mjs";
import { updatedRuntimeRecord } from "./preview-runtime-record.ts";
import { addVersionBodyFor, syntheticProvider } from "./preview-deployment-version.test-utils.ts";

const adder = "synthetic-version-adder";

export async function bindingFixture(pr = 17, source, stage) {
  const reader = stage?.reader ?? "synthetic-container-reader";
  const id = source?.bindings.approval.vercel_deployment_id ?? stage?.deploymentId ?? "dpl_syntheticRecord"+pr;
  const container = stage ?? deploymentSecretWorld({pr, deploymentId:id});
  const { desired, world, key, lease, input: { request: metadata } } = container;
  if (!stage) world.putObject(lease, { token:"synthetic-holder", expiresAt:Date.now()+60_000 });
  const approval = {
    repository_id:desired.resources.repository_id, pr_number:String(pr),
    head_sha:desired.version.head_sha, head_ref:desired.branch.head_ref, vercel_deployment_id:id,
    neon_project_id:"stub-project", neon_branch_id:"br-sample-"+pr,
  };
  const deploymentOrigin = source?.deploymentOrigin ?? "https://workspace-pr"+pr+"-abcdef.vercel.app";
  const bindings = source?.bindings ?? {
    approval,
    rollout:approvedRollout(desired,{generation:"171"},approval,"sha256:"+"5".repeat(64)),
    database:{ secretId:previewEnvironmentSecretId(desired.environment_id,"database"), version:"1",
      endpoint:"6".repeat(64), neonProjectId:approval.neon_project_id, neonBranchId:approval.neon_branch_id },
    callback:{originDigest:previewCallbackOriginFingerprint(deploymentOrigin)}
  };
  const claim = source?.claim ?? {
    repository_id:approval.repository_id,environment_id:desired.environment_id,pr_number:approval.pr_number,
    workflow_id:"3021",run_id:"123",run_attempt:"1",workflow_sha:"c".repeat(40),head_sha:approval.head_sha,
  };
  const record=await updatedRuntimeRecord(bindings,deploymentOrigin);
  assert.ok(record);
  const hooks={}, decisions=[], writes=[], calls=[], journal=timedRecordWorld();
  const provider=syntheticProvider({pr,id,createdAt:()=>hooks.createdAt?.()??new Date().toISOString()});
  const phaseKey=phase=>deploymentBindingKey(desired.environment_id,desired.version.head_sha,phase);
  const at=phase=>journal.at(phaseKey(phase));
  const read=phase=>JSON.parse(new TextDecoder().decode(at(phase).live.bytes));
  const alter=(phase,update)=>{
    const row=at(phase).live;
    row.bytes=new TextEncoder().encode(JSON.stringify({...read(phase),...update}));
  };
  const request = async function(url,init) {
    const target=new URL(url);
    const auth=new Headers(init.headers).get("authorization");
    const verb=init.method;
    calls.push({url,verb});
    const write=verb==="POST";
    const resource="https://secretmanager.googleapis.com/v1/"+provider.parent;
    const version=url.startsWith(resource+"/versions")||url===resource+":addVersion";
    const ledger=auth==="Bearer "+accessToken;
    const phase=version?"version":target.searchParams.get("name")===phaseKey("intent")?"intent":"confirmed";
    if(write)writes.push(phase);
    if(write && hooks.before?.(phase)===false) throw new Error("unavailable");
    assert.equal(auth,"Bearer "+(ledger?accessToken:version&&write?adder:reader));
    const reply=await (version?provider.request:ledger?journal.request:metadata)(url,init);
    if(write)await hooks.after?.(phase);
    return reply;
  };
  const input={
    desired,bindings,claim,deploymentOrigin,approvalGeneration:source?.approvalGeneration??"170",
    sandboxAccessToken:reader,bindingJournalToken:accessToken,request,
    owned: async ()=>hooks.owned?hooks.owned():true,
    stillCurrent: async permission=>hooks.current?hooks.current(permission):true,
  };
  const write={...input,versionAccessToken:adder,authorize:async permission=>{
    decisions.push(permission);
    return hooks.approve?hooks.approve(permission):true;
  }};
  return {write,input,record,provider,container,journal,at,read,alter,decisions,writes,calls,hooks,
    generation:stage ? stage.generation : world.objects.get(key).generation,expectedBody:addVersionBodyFor(record)};
}

// Pass a real controller observation through a separate simulated container.
// The existing rollout still has its in-memory channel. These bytes come back
// only from the addVersion payload, so the two handoffs must agree exactly.
export async function publishedRecordVersion(options) {
  const {readProbedPreview}=await import("./probed-preview.mjs");
  const {installPreviewBinding,verifyInstalledPreviewBinding}=await import("./install-preview-binding.mjs");
  const proof=await readProbedPreview(options);
  assert.equal(proof?.state,"probed");
  const {claim,approvalGeneration,target}=proof.publication;
  const {bindings,expected:{deploymentOrigin}}=target;
  const sample=await bindingFixture(Number(claim.pr_number),{bindings,deploymentOrigin,claim,approvalGeneration});
  assert.deepEqual(sample.input.desired,proof.demand.scope.desired);
  sample.hooks.current=()=>proof.demand.stillRequested();
  sample.hooks.approve=async permission=>{
    for(const [key,value] of Object.entries({...claim,...bindings.approval}))assert.equal(permission[key],value);
    assert.equal(permission.approval_generation,approvalGeneration);
    assert.equal(permission.image_digest,bindings.rollout.image_digest);
    return proof.stillPublished();
  };
  const created=await installPreviewBinding(sample.write);
  assert.equal(created.state,"binding-confirmed");
  assert.deepEqual(await verifyInstalledPreviewBinding(sample.input),created);
  assert.deepEqual(sample.writes,["intent","version","confirmed"]);
  assert.deepEqual(sample.provider.payloads,[sample.expectedBody]);
  const {payload}=JSON.parse(sample.provider.payloads[0]);
  const bytes=new Uint8Array(Buffer.from(payload.data,"base64"));
  assert.deepEqual(bytes,sample.record);
  return {bytes,name:sample.provider.versions[0].name};
}

// What a retirement has once the deployment's URL is gone: the installation's
// bindings and the container's identity, never the origin or the claim. The
// synthetic provider names its secrets by project number, as Secret Manager
// accepts either form, and the synthetic bucket omits the generation header
// Cloud Storage sends with every media reply; supply both here.
export function retiringInput(sample) {
  const { desired, bindings, sandboxAccessToken, bindingJournalToken, request } = sample.input;
  const { createTime, etag } = sample.container.secret;
  const byNumber = url => url.replace(
    "https://secretmanager.googleapis.com/v1/projects/deskohub-workspace-sandbox/secrets/",
    "https://secretmanager.googleapis.com/v1/projects/759037106024/secrets/");
  const retiring = async (url,init) => {
    const reply = await request(byNumber(url),init);
    const generation = new URL(url).searchParams.get("generation");
    if (!generation || reply.status !== 200) return reply;
    return new Response(await reply.arrayBuffer(),{headers:{"content-type":"application/json","x-goog-generation":generation}});
  };
  return {
    desired:structuredClone(desired), bindings:structuredClone(bindings), secret:{createTime,etag},
    sandboxAccessToken, bindingJournalToken, request:retiring,
  };
}
