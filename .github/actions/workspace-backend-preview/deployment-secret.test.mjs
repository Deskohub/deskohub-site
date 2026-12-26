import assert from "node:assert/strict";
import { test } from "node:test";
import { previewFrontendPrincipal } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { deploymentSecretWorld } from "./deployment-secret.test-utils.mjs";
import { readPreviewDeploymentSecret, heldPreviewDeploymentSecret } from "./environment-secret.mjs";

const inspect = sample => readPreviewDeploymentSecret(sample.input);
const putLease = (sample, token = "local") =>
  sample.world.putObject(sample.lease,{token,expiresAt:Date.now()+60_000});

for(const phase of ["empty","services","frontend"]) {
  test("the "+phase+" record container agrees with Alchemy, its direct policy and the reviewed deployment",async()=>{
    const sample=deploymentSecretWorld({phase});
    const {world,key,secret,policy,url}=sample;
    const answer=await inspect(sample);
    const expected = {generation:world.objects.get(key).generation,createTime:secret.createTime,etag:secret.etag,policyEtag:policy.etag,grants:sample.grants};
    assert.deepEqual(answer,expected);
    assert.ok(Object.isFrozen(answer));
    assert.ok(Object.isFrozen(answer.grants));
    assert.deepEqual(sample.calls.filter(({target})=>target.startsWith("https://secretmanager.")).map(({target})=>target),[
      url,url+":getIamPolicy?options.requestedPolicyVersion=3"
    ]);
    assert.ok(sample.calls.every(({target,init})=>init.method==="GET"&&!target.includes(":access")&&
      !target.includes("/versions") && !target.includes("-database")&&!init.body));
    assert.equal(await heldPreviewDeploymentSecret(sample.input),undefined);
    putLease(sample);
    assert.equal(await inspect(sample),undefined);
    assert.deepEqual(await heldPreviewDeploymentSecret(sample.input),expected);
  });

  test("the "+phase+" container has to remain unchanged through the policy and lease observations",async()=>{
    for (const edit of [
      x=>x.world.putObject(x.key,x.row),
      x=>x.world.objects.delete(x.key),
      x=>putLease(x,"different"),
    ]) {
      const sample=deploymentSecretWorld({phase});
      putLease(sample);
      sample.hooks.push(target=>{ if(target.includes(":getIamPolicy")) edit(sample); });
      assert.equal(await heldPreviewDeploymentSecret(sample.input),undefined);
    }
  });

  test("another deployment, PR, access phase, stage or provider row cannot stand in for "+phase,async()=>{
    for (const edit of [
      x=>x.input.deploymentId="dpl_sibling",
      x=>x.input.desired=deploymentSecretWorld({pr:18}).desired,
      x=>x.input.phase=phase==="empty"?"services":"empty",
      x=>x.secret.labels["alchemy-id"]="previewenvironmentdatabasesecret",
      x=>x.secret.labels["alchemy-stage"]=deploymentSecretWorld({pr:18}).desired.environment_id,
      x=>x.secret.createTime="2026-01-03T00:00:00Z",
      x=>x.secret.etag="changed",
      x=>x.secret.rotation={},
      x=>x.secret.name=x.secret.name.replace("-runtime-","-database-"),
      x=>x.row.status="deleting",
      x=>x.row.status="updating",
      x=>x.row.adopting=true,
      x=>x.row.downstream.push("another-reader"),
      x=>x.row.downstream.push(x.row.downstream[0]),
      x=>x.row.props.secretId+="-copy",
      x=>x.row.attr.replication.userManaged.replicas.push({location:"europe-west2"}),
      x=>x.row.attr.versionAliases={latest:"1"},
      x=>x.policy.version=0,
      x=>delete x.policy.etag,
      x=>x.policy.auditConfigs=[],
      x=>x.policy.bindings=[{role:"roles/secretmanager.secretAccessor",members:["allUsers"]}],
      x=>x.policy.bindings=[{role:"roles/editor",members:[]}],
    ]) {
      const sample=deploymentSecretWorld({phase});
      edit(sample);
      assert.equal(await inspect(sample),undefined,String(edit));
    }
  });
}

test("only service accounts plus the exact signed deployment can read the ready record",async()=>{
  for (const edit of [
    b=>b.members.pop(),b=>b.members.push(b.members[0]),b=>b.members[0]=b.members[1],
    b=>b.members[2]=previewFrontendPrincipal("dpl_SyntheticReplacement"),
    b=>b.members[2]="serviceAccount:foreign@invalid",
    b=>b.members.push("allAuthenticatedUsers"),
    b=>b.condition={},b=>b.role="roles/secretmanager.admin",b=>b.foreign=true,
  ]) {
    const sample=deploymentSecretWorld({phase:"frontend"});
    edit(sample.policy.bindings[0]);
    assert.equal(await inspect(sample),undefined,String(edit));
  }
  const sample=deploymentSecretWorld({phase:"frontend"});
  sample.policy.bindings[0].members.reverse();
  sample.row.downstream.reverse();
  assert.ok(await inspect(sample));
});

test("incomplete or redirected metadata is refused without a second attempt",async()=>{
  for(const respond of [()=>Promise.reject(new Error("synthetic")),()=>Response.json({}, {status:404}),
    ()=>Response.json({error:"refused"}),()=>Response.redirect("https://elsewhere.invalid/")]) {
    const sample=deploymentSecretWorld();
    const {request}=sample.input;
    let sent=0;
    sample.input.request=(url,init)=>{
      if(!url.includes(":getIamPolicy"))return request(url,init);
      sent++;
      return respond();
    };
    assert.equal(await inspect(sample),undefined);
    assert.equal(sent,1);
  }
});

test("an invalid target never reads the bucket or the secret",async()=>{
 const sample=deploymentSecretWorld();
 for(const delta of [{phase:"other"},{phase:["empty"]},{deploymentId:""},{deploymentId:"../latest"},
   {desired:{...sample.desired,pr_number:18}},{accessToken:""},{request:undefined},{secretId:sample.secretId},
   {key:sample.key},{name:sample.name},{version:"1"}]) {
   assert.equal(await readPreviewDeploymentSecret({...sample.input,...delta}),undefined);
 }
 assert.deepEqual(sample.calls,[]);
});

test("the observed member rows must match the secret's own policy in the same lease",async()=>{
  for (const phase of ["empty","services","frontend"]) {
    const sample=deploymentSecretWorld({phase});
    const {world,keys,names,key}=sample;
    const reader=keys.api??key.replace(sample.row.logicalId,names.logicalIds.api);
    assert.notEqual(reader,key);
    if(phase==="empty")world.putObject(reader,{});
    else world.objects.delete(reader);
    assert.equal(await inspect(sample),undefined);
    putLease(sample);
    assert.equal(await heldPreviewDeploymentSecret(sample.input),undefined);
  }
});
test("changing a reader during the provider policy read invalidates the combined observation",async()=>{
  const sample=deploymentSecretWorld({phase:"frontend"});
  const {world,keys}=sample;
  const original=world.objects.get(keys.worker);
  sample.hooks.push(target=>{
    if(target.includes(":getIamPolicy"))world.putObject(keys.worker,original.body);
  });
  assert.equal(await inspect(sample),undefined);
  putLease(sample);
  assert.equal(await heldPreviewDeploymentSecret(sample.input),undefined);
});

test("an environment lease never grants access to the record stack",async()=>{
  const sample=deploymentSecretWorld({phase:"services"});
  const env = "DeskohubWorkspacePreviewEnvironment/" + sample.desired.environment_id + "/";
  const key = env + "__lease__.json";
  sample.world.putObject(key,{token:"different",expiresAt:Date.now()+60_000});
  assert.equal(await heldPreviewDeploymentSecret(sample.input),undefined);
  assert.ok(await inspect(sample));
  putLease(sample);
  assert.ok(await heldPreviewDeploymentSecret(sample.input));
  assert.ok(sample.calls.every(({target})=>!decodeURIComponent(target).includes(env)));
});
test("neither a matching environment-owned secret nor a row outside the record stack may establish ownership",async()=>{
  const foreign="DeskohubWorkspacePreviewEnvironment";
  for (const replace of ["label","key","reader"]) {
    const sample=deploymentSecretWorld({phase:"frontend"});
    const {secret,world,keys}=sample;
    const key=replace==="reader"?keys.worker:sample.key;
    if(replace==="label")secret.labels["alchemy-stack"]=foreign.toLowerCase();
    else {
      const row = world.objects.get(key);
      world.objects.delete(key);
      world.objects.set(key.replace(/^[^/]+/,foreign),row);
    }
    assert.equal(await inspect(sample),undefined);
    putLease(sample);
    assert.equal(await heldPreviewDeploymentSecret(sample.input),undefined);
  }
});
