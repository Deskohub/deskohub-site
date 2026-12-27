import assert from "node:assert/strict";
import { extendFixture } from "./request-history.test-utils.mjs";
import { previewQueueTopics } from "../../../workspace-cloud-run/src/preview-environment.mjs";
import {recordPreviewDrain} from "../../../../.github/actions/workspace-backend-preview/drain-controller.mjs";
import { drainStorageFixture } from "./preview-drain.test-utils.mjs";
import {independentReopenings} from "./reopen-updated-preview.test-utils.mjs";
import { withdrawPreviewFrontend,closePreviewApi } from "./stop-preview-admission.mjs";
import {retirePreviewQueue} from "./retire-preview-queue.mjs";

export const preparingShutdown = async (current) => {
  const clean=await independentReopenings("publishing",current);
  return () => shutdownOf(clean());
};

export function shutdownOf(stage) {
  const {prior,options:dispatch}=stage;
  const {run,pr,desired,mock,suite}=prior;
  const storage=drainStorageFixture(run,pr,desired,dispatch,{ recordCalls: false });
  const {capture}=storage;
  const permissions=[];
  const options={...storage.options,authorizeShutdown:async function(target){
    assert.equal(this,undefined);
    assert.ok(Object.isFrozen(target));
    assert.equal(target.head_sha,desired.version.head_sha);
    assert.equal(target.deployment_id,stage.sample.evidence.next.bindings.rollout.deployment_id);
    permissions.push(target);
    return capture.allowed!==false;
  }};
  const drain=async()=>{
    assert.deepEqual(await withdrawPreviewFrontend(options),{state:"frontend-withdrawn"});
    assert.deepEqual(await closePreviewApi(options),{state:"api-closed"});
    for(const topic of previewQueueTopics){
      assert.deepEqual(await retirePreviewQueue(options),{state:"enqueue-revoked",topic});
    }
    assert.deepEqual(await recordPreviewDrain(options),{state:"drain-recorded"});
  };
  return extendFixture(stage, storage, { options, drain, permissions, mock, suite });
}
