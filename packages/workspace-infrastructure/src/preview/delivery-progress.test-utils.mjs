import assert from "node:assert/strict";
import { previewQueueTopics } from "../../../workspace-cloud-run/src/preview-environment.mjs";
import { sampleClosedDrain } from "../../../../.github/actions/workspace-backend-preview/closure-controller.mjs";
import { removalHistory } from "../../../../.github/actions/workspace-backend-preview/queue-removal-history.mjs";
import { forgetDatabaseValue, forgetSettingsValue } from "../../../../.github/actions/workspace-backend-preview/initial-database.test-utils.mjs";
import { accessToken as fixtureToken } from "../../../../.github/actions/workspace-backend-preview/drain-receipt.test-utils.mjs";
import { installedRetirementProgress, retirementProgress } from "../../../../.github/actions/workspace-backend-preview/retirement-history.mjs";
import { queueRemovalFixture } from "./preview-queue-removal.test-utils.mjs";
import { removeNextPreviewQueue } from "./remove-drained-queue.mjs";

export const afterQueues = async (suite = queueRemovalFixture(), number = 1, merged = true) => {
  const { closed, mock, journals } = suite;
  const current = await closed(number, merged);
  for (const topic of previewQueueTopics) {
    assert.deepEqual(await removeNextPreviewQueue(current.options), {state: "queue-removed", topic});
  }
  const { scope, target, stage, input } = await current.inspect(previewQueueTopics.length);
  const { options, desired } = current;
  const snapshot = await sampleClosedDrain(options);
  const queues = await removalHistory(options, scope, snapshot, []);
  const source = { desired, accessToken: fixtureToken, request: journals.request };
  const installed = Object.hasOwn(options, "bindingJournalToken");
  const progress = await (installed ? installedRetirementProgress : retirementProgress)(source, snapshot, queues);
  assert.equal(progress.next, installed ? "record-frontend" : "tasks-worker-invoker");
  const object = (id) => mock.storage.objects.get(current.run.prefix + id + ".json");
  return { current, mock, journals, scope, stage, target, input, object, snapshot, queues, source, progress };
};

// `active.retained` keeps the services, revisions and pins a real
// publication left; otherwise give each synthetic service distinct ones.
export const deliveryFixture = async (active = queueRemovalFixture(), number = 1, merged = true) => {
  const setup = await afterQueues(active, number, merged);
  const { current, journals, mock, scope } = setup;
  const { desired, options, hooks } = current;
  const { retirementKey } = await import("../../../../.github/actions/workspace-backend-preview/retirement-journal.mjs");
  const environment = desired.environment_id;
  const accessToken = "synthetic-retirement";
  const approvals = [];
  const writes = [];
  const actions = {};
  const pair = (stepId,phase) => journals.at(retirementKey(environment,stepId,phase));
  const owned = new Map();
  for (const [name, live] of mock.running) {
    if (!name.includes("/services/" + environment + "-")) continue;
    const suffix=String(owned.size + 1);
    if(!active.retained){
      if(!scope.publication)live.service.etag='"service-' + suffix + '"';
      live.revision.etag='"revision-' + suffix + '"';
      live.revision.uid='00000000-aaaa-4eee-bf00-00000000000' + suffix;
    }
    owned.set(name,live);
  }
  assert.equal(owned.size,3);
  const missing = () => Response.json({error:{code:404,status:"NOT_FOUND"}},{status:404});
  const gone = new Set();
  const physical = (url) => {
    const name=decodeURIComponent(url.pathname.substring(4));
    if(url.hostname==="run.googleapis.com"){
      const live=owned.get(name);
      assert.ok(live && mock.running.has(name));
      assert.equal(url.searchParams.get("etag"), live.service.etag);
      assert.deepEqual(live.policy.bindings, []);
      const service={"@type":"type.googleapis.com/google.cloud.run.v2.Service",name,uid:live.service.uid};
      mock.running.delete(name);
      for(const revision of current.old?.keys()??[]){
        if(revision.startsWith(name+"/revisions/"))current.old.delete(revision);
      }
      gone.add(name);
      return Response.json({name:name.split("/services/")[0]+"/operations/retire-service",done:true,metadata:service,response:service});
    }
    if(url.hostname==="secretmanager.googleapis.com"){
      const entry=Array.from(mock.sandbox.secrets.entries()).find(([key])=>key.split("/secrets/")[1]===name.split("/secrets/")[1]);
      assert.ok(entry && ["database", "settings"].some(purpose => name.endsWith("/" + environment + "-" + purpose)));
      const [key,record]=entry;
      assert.deepEqual(record.accessPolicy.bindings,[]);
      assert.equal(url.searchParams.get("etag"),mock.resources.get(key).etag);
      // The sandbox keeps the secret under its project number and ID.
      const alias="projects/"+desired.resources.project+"/secrets/"+name.split("/secrets/")[1];
      if (name.endsWith("-database")) forgetDatabaseValue(record);
      if (name.endsWith("-settings")) forgetSettingsValue(record);
      mock.sandbox.secrets.delete(key);
      mock.resources.delete(key);
      mock.resources.delete(alias);
      gone.add(name);
      gone.add(key);
      gone.add(alias);
      return Response.json({});
    }
    assert.equal(url.hostname,"iam.googleapis.com");
    const id=name.split("/serviceAccounts/")[1];
    const account=Array.from(mock.sandbox.accounts.values()).find(({live})=>live.uniqueId===id);
    assert.ok(account?.live.email.startsWith(environment+"-"));
    const {email,name:key}=account.live;
    assert.deepEqual(mock.sandbox.queues.invokerPolicies.get(email).bindings??[],[]);
    mock.sandbox.queues.invokerPolicies.delete(email);
    mock.sandbox.accounts.delete(key);
    mock.resources.delete(key);
    gone.add(key);
    gone.add("projects/-/serviceAccounts/"+email);
    return Response.json({});
  };
  hooks.intercept = async (url,init) => {
    const custom = await actions.during?.(url,init);
    if(custom)return custom;
    const name = decodeURIComponent(url.pathname.substring(4));
    if(gone.has(name)) return missing();
    // The deployment record has its own provider and checks for deletion.
    if (url.hostname === "secretmanager.googleapis.com" && name.includes("-runtime-")) return;
    const policy = name.endsWith(":setIamPolicy");
    if (policy || (init.method==="DELETE" && url.hostname!=="storage.googleapis.com")){
      writes.push(name);
      const blocked=await actions.before?.(name);
      if(blocked)return blocked;
      if(!policy){
        const result=physical(url);
        return (await actions.removed?.(name,result))??result;
      }
    }
  };
  const request = async (input,init) => {
    if(init.headers?.Authorization==="Bearer "+accessToken){
      const url = new URL(input);
      const other = await actions.record?.(url,init);
      if(other)return other;
      const result = await journals.request(input,{...init,headers:{...init.headers,Authorization:"Bearer "+fixtureToken}});
      return (await actions.persisted?.(url,init,result))??result;
    }
    return options.request(input,init);
  };
  const authorizeRetirement=async function(permission){
    assert.equal(this,undefined);
    assert.equal(arguments.length,1);
    assert.ok(Object.isFrozen(permission));
    approvals.push(permission);
    return actions.approve ? actions.approve(permission) : true;
  };
  return {...setup, approvals, writes, actions, pair, gone, owned,
    options:{...options,request,retirementAccessToken:accessToken,authorizeRetirement}};
};
