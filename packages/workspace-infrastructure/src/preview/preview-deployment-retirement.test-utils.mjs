import { accessToken as fixtureToken } from "../../../../.github/actions/workspace-backend-preview/drain-receipt.test-utils.mjs";
import assert from "node:assert/strict";
import { projectId, repositoryId, teamId } from "../../../../.github/actions/workspace-backend-preview/target.mjs";
import {queueRemovalFixture} from "./preview-queue-removal.test-utils.mjs";
import { registryFixture, registrySuite } from "./registry-finalization.test-utils.mjs";
import { retirePreviewRegistry } from "./retire-preview-registry.mjs";

export { registrySuite };

// The provider knows the PR number and immutable ID even for a failed
// deployment at an earlier head. It never uses a host or an alias to delete.
export async function closedFrontend({number=1, ready, merged=true, retireImages=true} = {}) {
  const prior = await registryFixture({number, ready, merged});
  if (retireImages) assert.deepEqual(await retirePreviewRegistry(prior.options), {state: "registry-retired"});
  return frontendFor(prior);
}

// Reuse the settled cloud state across independent simulations. Each owns
// its own frontend provider and immutable metadata history, unless
// `original` passes the Vercel deployments and journal bucket a real
// publication already wrote; those are kept by reference.
export function frontendFor(prior, original = {}) {
  const { current, scope } = prior;
  const number=Number(current.desired.resources.pr_number);
  const journals=original.journals ?? queueRemovalFixture().journals;
  const { desired, pr } = current;
  const { approval } = scope;
  const approved = approval.vercel_deployment_id;
  const branch = approval.head_ref;
  const earlier = "dpl_earlier" + number;
  const deploymentJournalAccessToken = "synthetic-frontend-journal";
  const vercelRemovalAccessToken = "synthetic-frontend-removal";
  const metadataToken = "synthetic-frontend-metadata";
  const environment = desired.environment_id;
  const entries = original.entries ?? new Map();
  const events = {};
  const reads = [];
  const deleted = [];
  const writes = [];
  const permissions = [];
  const record = (id = "plan") => journals.at("preview-deployments/v1/" + environment + "/" + id + ".json");
  const add = (id, head, offset, state = "READY") => {
    const createdAt = Date.parse(pr.closed_at) - offset;
    const meta = { githubCommitRef: branch, githubRepoId: String(repositoryId), githubCommitSha: head, githubPrId: String(number) };
    const deployment = {
      id, type: "LAMBDAS", projectId, ownerId: teamId, target: null, public: false, readyState: state, createdAt, meta,
      url: "deskohub-workspace-site-unit-" + number + ".vercel.app",
      gitSource: {type:"github", repoId:repositoryId, ref:branch, sha:head, prId:number},
    };
    const listed = { uid:id, projectId, target:null, meta, state, readyState:state, created:createdAt, createdAt };
    entries.set(id, {deployment,listed});
  };
  if (!original.entries) {
    for (const [index, head] of (scope.publication?.history ?? []).entries()) {
      add(head.deployment_id, head.head_sha, 5000 + index * 1000);
    }
    add(approved, approval.head_sha, 2000);
    add(earlier, "5".repeat(40), 3000, "CANCELED");
  }

  async function vercel(url,init) {
    const method = init.method ?? "GET";
    assert.equal(url.origin,"https://api.vercel.com");
    assert.equal(init.redirect,"error");
    assert.ok(init.signal instanceof AbortSignal);
    if(url.pathname==="/v2/oauth/access_token"){
      assert.equal(method,"POST");
      return Response.json({token_type:"Bearer",access_token:metadataToken});
    }
    assert.equal(url.searchParams.get("teamId"),teamId);
    if(method==="DELETE"){
      const id=url.pathname.split("/").at(-1);
      assert.equal(url.pathname,"/v13/deployments/"+id);
      assert.equal(url.search,"?teamId="+teamId);
      assert.equal(init.body,undefined);
      assert.equal(init.headers.Authorization,"Bearer "+vercelRemovalAccessToken);
      assert.ok(record("plan").live && record(id).live);
      assert.ok(prior.isGone());
      assert.ok(entries.has(id));
      deleted.push(id);
      const refused=await events.beforeDelete?.(id);
      if(refused)return refused;
      entries.delete(id);
      return (await events.afterDelete?.(id)) ?? Response.json({state:"DELETED",uid:id});
    }
    assert.equal(method,"GET");
    assert.equal(init.headers.Authorization,"Bearer "+metadataToken);
    reads.push(url.pathname);
    const response=await events.read?.(url);
    if(response)return response;
    if(url.pathname==="/v9/projects/"+projectId){
      return Response.json({id:projectId, accountId:teamId,ssoProtection:{deploymentType:"preview"}});
    }
    if(url.pathname==="/v7/deployments"){
      assert.equal(url.searchParams.get("projectId"),projectId);
      assert.equal(url.searchParams.get("branch"),branch);
      const deployments=[...entries.values()].map(({listed})=>listed);
      return Response.json({deployments,pagination:{count:deployments.length,next:null,prev:null}});
    }
    if(url.pathname.startsWith("/v13/deployments/")){
      const id = url.pathname.split("/").at(-1);
      const body=entries.get(id)?.deployment;
      return body?Response.json(body):Response.json({error:{code:"not_found",message:"Deployment not found."}},{status:404});
    }
    throw new Error("Unexpected frontend call");
  }
  const request = async (input,init) => {
    const url=new URL(input);
    if(url.hostname==="api.vercel.com")return vercel(url,init);
    if(init.headers?.Authorization==="Bearer "+deploymentJournalAccessToken){
      assert.equal(url.hostname,"storage.googleapis.com");
      if(init.method==="POST") writes.push(url.searchParams.get("name"));
      const answer=await journals.request(input,{...init,headers:{...init.headers,Authorization:"Bearer "+fixtureToken}});
      return (await events.record?.(url,init,answer))??answer;
    }
    return prior.options.request(input,init);
  };
  const credentials={
    ...prior.options.credentials, VERCEL_CLIENT_ID:"synthetic-client",
    VERCEL_CLIENT_SECRET:"synthetic-secret",VERCEL_INSTALLATION_ID:"synthetic-installation",
  };
  const verifyFrontendUnused=async function(permission){
    assert.equal(this,undefined);
    assert.ok(Object.isFrozen(permission));
    assert.equal(permission.environment_id, environment);
    return events.idle?events.idle(permission):true;
  };
  const authorizeDeploymentRemoval=async function(permission){
    assert.equal(this,undefined);
    assert.ok(Object.isFrozen(permission));
    assert.equal(permission.environment_id, environment);
    assert.equal(permission.head_sha, approval.head_sha);
    assert.equal(permission.deployment_id, approved);
    assert.equal(permission.closed_at,pr.closed_at);
    permissions.push(permission);
    return events.authorize?events.authorize(permission):true;
  };
  const options = {...prior.options,credentials,deploymentJournalAccessToken,vercelRemovalAccessToken,
    authorizeDeploymentRemoval,verifyFrontendUnused,request};
  return {...prior,frontend:()=>frontendFor(prior,original),options,entries,approved,earlier,events,record,permissions,reads,deleted,writes,add};
}
