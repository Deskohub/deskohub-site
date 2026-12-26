import assert from "node:assert/strict";
import * as Redacted from "effect/Redacted";
import { previewRecordPlan, previewRecordStack } from "@deskohub/workspace-cloud-run/preview-environment";
import { setup } from "../../../../.github/actions/workspace-backend-preview/provider-inventory.test-utils.mjs";
import { previewStackPrefix } from "../../../../.github/actions/workspace-backend-preview/preview-state.mjs";
import { readPreviewRecordStage } from "../../../../.github/actions/workspace-backend-preview/deployment-stage.mjs";
import { createRequestedFoundation } from "./create-requested-foundation.mjs";
import { foundationProvider } from "./foundation-deploy.test-utils.mjs";
import { applyPreviewRecord } from "./preview-record-deploy.ts";

// Start the separate record stack over an actual synthetic foundation.
// Only the Alchemy transport may add a secret, a grant or a state row.
export async function recordDeploymentWorld() {
  const mock = foundationProvider();
  const suite = setup();
  const worlds = await Promise.all([1,2].map(async (prNumber) => {
    const run = mock.forPr(suite,prNumber);
    const { desired, options } = run;
    assert.equal((await createRequestedFoundation(options)).state,"foundation-created");
    const prefix = previewStackPrefix(previewRecordStack,desired.environment_id);
    const lease = prefix + "__lease__.json";
    const rows = mock.storage.objects;
    const hooks = {};
    const calls = [];
    const approvals = [];
    const stateToken = "synthetic-record-state-"+prNumber;
    const providerToken = "synthetic-record-deploy-"+prNumber;
    const accessToken = options.sandboxAccessToken;
    const ownedRows = (key) => [...rows].filter(([name])=>name.startsWith(key));
    const request = async (input,init) => {
      const url = new URL(input);
      const method = init.method??"GET";
      const token = new Headers(init.headers).get("authorization");
      const state = url.hostname==="storage.googleapis.com";
      const metadata = token==="Bearer "+accessToken;
      const call = {url,method,metadata};
      calls.push(call);
      if (metadata) assert.equal(method,"GET");
      else {
        assert.equal(token, "Bearer "+(state ? stateToken : providerToken));
        if(!state) assert.equal(url.hostname,"secretmanager.googleapis.com");
      }
      const key = url.searchParams.get("prefix") ?? url.searchParams.get("name") ?? decodeURIComponent(url.pathname.split("/o/")[1]??"");
      if (state && !metadata) assert.ok(key.startsWith(prefix));
      const failed = await hooks.before?.(call);
      if (failed) return failed;
      const reply = state && key.startsWith(prefix) ? await mock.storage.request(input,init) : await options.request(input,init);
      return (await hooks.after?.(call,reply)) ?? reply;
    };
    const inspect = deployments=>readPreviewRecordStage({desired,deployments,accessToken,request});
    const proposal = (deployments,stage) => {
      const plan = previewRecordPlan(prNumber,deployments);
      const last = plan.records.at(-1);
      const prior = stage.records.at(-1);
      return {prNumber,deployments,generations:stage.generations,
        ...(last.phase==="empty"?{}:{policyEtag:prior.secret.policyEtag}),
        accessToken:Redacted.make(providerToken),stateAccessToken:Redacted.make(stateToken),request,
        authorize:async (logicalId,owned) => {
          assert.ok(rows.has(lease));
          assert.ok(await owned());
          assert.ok(Object.values(last.identity.logicalIds).includes(logicalId));
          assert.equal(JSON.parse(rows.get(prefix+logicalId+".json").text).status,"creating");
          approvals.push(logicalId);
          return hooks.authorize?hooks.authorize(logicalId,owned):true;
        }};
    };
    const create = async (before,after) => {
      const stage = await inspect(before);
      assert.ok(stage,"exact starting stage");
      const result = await applyPreviewRecord(proposal(after,stage));
      assert.ok(result,"approved apply");
      assert.ok(!rows.has(lease));
      const final = await inspect(after);
      assert.ok(final,"exact final stage");
      assert.deepEqual(final.generations,result.generations);
      assert.deepEqual(final.accounts,stage.accounts);
      const {secret}=final.records.at(-1);
      if (after.at(-1).phase==="empty") assert.equal(result.container.createTime,secret.createTime);
      else assert.equal(result.policyEtag,secret.policyEtag);
      return final;
    };
    const id = "dpl_Approved"+prNumber;
    const phases = (deploymentId=id)=>["empty","services","frontend"].map(phase=>({phase,deploymentId}));
    return {options,prNumber,desired,inspect,create,proposal,request,id,phases,approvals,lease,rows,hooks,calls,prefix,
      accounts:()=>structuredClone(ownedRows(run.prefix)), records:()=>structuredClone(ownedRows(prefix))};
  }));
  mock.writes.splice(0);
  return {mock,worlds};
}
