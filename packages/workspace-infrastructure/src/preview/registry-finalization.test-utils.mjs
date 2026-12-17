import assert from "node:assert/strict";
import {
  previewDeliverySteps, previewQueueTopics,
} from "../../../workspace-cloud-run/src/preview-environment.mjs";
import { done, notFound } from "../../../../.github/actions/workspace-backend-preview/registry-deletion.test-utils.mjs";
import { queueRemovalFixture } from "./preview-queue-removal.test-utils.mjs";
import { deliveryFixture } from "./delivery-progress.test-utils.mjs";
import { retireNextPreviewDelivery } from "./retire-preview-delivery.mjs";
import { syntheticSandbox, registryOf } from "./preview-registry-retirement.test-utils.ts";

// Seed the serving rollout with the exact repository and Alchemy row that
// the pinned create provider produced, before the drain is recorded.
export const registrySuite = async (numbers) => {
  const active = queueRemovalFixture();
  const registry = syntheticSandbox(numbers);
  for (const n of numbers) await registry.create(n);
  const original = active.mock.forPr;
  active.mock.forPr = (suite, n, ...args) => {
    const run = original(suite, n, ...args);
    const { url, rowKey } = registryOf(n);
    const row = registry.storage.objects.get(rowKey);
    active.suite.registryState.objects.set(rowKey,{body:JSON.parse(row.text), generation:row.generation});
    const request = run.options.request;
    run.options.request = (input, init) => new URL(input).href === url ?
      registry.request(input, init) : request(input,init);
    return run;
  };
  return {active,registry};
};

export const registryFixture = async ({number=1,merged=true,ready,steps=previewDeliverySteps.length}={}) => {
  const {active,registry} = ready ?? await registrySuite([number]);
  const delivery = await deliveryFixture(active, number, merged);
  const { options, current, target, journals, pair } = delivery;
  const { registry: repo, prefix, rowKey, leaseKey, url: endpoint } = registryOf(number);
  const step = "image-repository";
  const digest = target.expected.rollout.image_digest;
  const tag = current.desired.version.image_tag;
  const calls = [];
  const approvals = [];
  const hooks = {};
  const images = [{ digest, tag }];
  const otherRefs = {services:[],revisions:[]};
  const isGone = () => !registry.repositories.has(repo.name);
  const retire = async () => {
    for(const {id} of previewDeliverySteps.slice(0,steps)) {
      assert.deepEqual(await retireNextPreviewDelivery(options), {state:"delivery-retired",step:id});
    }
  };
  await retire();
  const request = async (input,init) => {
    const url = new URL(input);
    const path = url.origin+url.pathname;
    const method = init.method;
    calls.push({url,method});
    const reply = await hooks.request?.(url,init);
    if(reply)return reply;
    if(url.hostname==="storage.googleapis.com"){
      const key=url.searchParams.get("prefix") ?? url.searchParams.get("name") ?? decodeURIComponent(url.pathname.split("/o/")[1]??"");
      if(key.startsWith(prefix))return registry.storage.request(input,init);
    }
    if(path===endpoint){
      if(method==="GET")return registry.request(input,init);
      assert.equal(method,"DELETE");
      assert.ok(registry.storage.objects.has(leaseKey));
      assert.equal(JSON.parse(registry.storage.objects.get(rowKey).text).status,"deleting");
      assert.ok(pair(step,"intent").live);
      assert.equal(pair(step,"completion").live,undefined);
      assert.equal(steps,previewDeliverySteps.length);
      assert.equal(journals.uploads().length>=previewQueueTopics.length+2*steps+1,true);
      assert.ok(registry.forget(number));
      return (await hooks.deleted?.())??Response.json(done());
    }
    if(path===endpoint+"/dockerImages"){
      if(isGone())return notFound();
      return Response.json({dockerImages:images.map(({digest,tag})=>({
        name:repo.name+"/dockerImages/backend@"+digest,uri:repo.image+"@"+digest,tags:[tag],
      }))});
    }
    if(path===endpoint+"/packages/backend/tags"){
      if(isGone())return notFound();
      return Response.json({tags:images.map(({digest,tag})=>({
        name:repo.packageName+"/tags/"+tag,version:repo.packageName+"/versions/"+digest,
      }))});
    }
    if(url.hostname==="run.googleapis.com" && url.searchParams.get("fields")?.includes("containers")){
      if(path.endsWith("/services"))return Response.json({services:otherRefs.services});
      if(path.endsWith("/services/-/revisions"))return Response.json({revisions:otherRefs.revisions});
    }
    return options.request(input,init);
  };
  const authorizeRegistryRemoval = async function(permission){
    assert.equal(this,undefined);
    assert.ok(Object.isFrozen(permission));
    assert.equal(permission.step,step);
    assert.equal(permission.environment_id,current.desired.environment_id);
    assert.equal(permission.image_digest,digest);
    approvals.push(permission);
    return hooks.approve?hooks.approve(permission):true;
  };
  const verifyRegistryUnused = async function(permission) {
    assert.equal(this,undefined);
    assert.ok(Object.isFrozen(permission));
    assert.equal(permission.image_digest,digest);
    return hooks.unused?hooks.unused(permission):true;
  };
  return {...delivery,registry,approvals,step,images,otherRefs,calls,hooks,repo,prefix,rowKey,leaseKey,isGone,
    options:{...options, request, authorizeRegistryRemoval, verifyRegistryUnused}};
};
