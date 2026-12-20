import { deployReaders, stack } from "./deployment-reader-state.test-utils.mjs";
import { createHash } from "node:crypto";
import { previewFrontendPrincipal } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { accessToken, desiredFor, project, projectNumber, rowFor, sandbox, secretFor } from "./secret-container.test-utils.mjs";

export const sampleDeploymentId = "dpl_syntheticRecord17";
export function deploymentSecretWorld({ pr = 17, deploymentId = sampleDeploymentId, phase = "empty" } = {}) {
  const desired = desiredFor(pr);
  const world = sandbox();
  const hash = createHash("sha256").update(deploymentId).digest("hex");
  const secretId = desired.environment_id + "-runtime-" + hash;
  const logical = "PreviewRecord" + hash.slice(0,40);
  const path = stack + "/" + desired.environment_id + "/";
  const key = path + logical + ".json";
  const lease = path + "__lease__.json";
  const name = "projects/" + projectNumber + "/secrets/" + secretId;
  const account = role => "serviceAccount:" + desired.resources.service_accounts[role];
  const principal = previewFrontendPrincipal(deploymentId);
  const members = phase === "empty" ? [] : [account("api"),account("worker")];
  const children = phase === "empty" ? [] : ["Api","Worker"];
  if (phase==="frontend") { members.push(principal); children.push("Frontend"); }
  const row = rowFor(desired);
  Object.assign(row,{ fqn:logical,logicalId:logical, downstream:children.map(role => "PreviewRecord" + role + hash.slice(0,40)) });
  Object.assign(row.props,{secretId});
  Object.assign(row.attr,{secretId,name});
  world.putObject(key,row);
  const secret = secretFor(desired);
  secret.name = name;
  secret.labels["alchemy-stack"] = stack.toLowerCase();
  secret.labels["alchemy-id"] = logical.toLowerCase();
  world.secrets.set(secretId,secret);
  const policy={etag:"BwYHCAkK",version:1};
  if(members.length)policy.bindings=[{role:"roles/secretmanager.secretAccessor",members}];
  const url = "https://secretmanager.googleapis.com/v1/projects/" + project + "/secrets/" + secretId;
  const {keys,names} = deployReaders(world,desired,deploymentId,phase);
  const grants = Object.fromEntries(Object.entries(keys).map(([role, path])=>
    [names.logicalIds[role],world.objects.get(path).generation]));
  const calls = [];
  const hooks = [];
  const request = async (target,init) => {
    calls.push({target,init});
    const result = target===url+":getIamPolicy?options.requestedPolicyVersion=3"
      ? Response.json(policy)
      : await world.request(target,init);
    for(const hook of hooks)hook(target,init);
    return result;
  };
  return { desired, world, row, key, lease, keys,names,grants, secretId, name, principal, secret, policy, calls, hooks, url,
    input:{desired,deploymentId,phase,accessToken,request} };
}
