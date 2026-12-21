import assert from "node:assert/strict";
import { extendFixture } from "./request-history.test-utils.mjs";
import { previewQueueTopics } from "../../../workspace-cloud-run/src/preview-environment.mjs";
import { timedRecordWorld } from "../../../../.github/actions/workspace-backend-preview/drain-receipt.test-utils.mjs";
import { recordPreviewDrain } from "../../../../.github/actions/workspace-backend-preview/drain-controller.mjs";
import { installedSandbox, publishedInstalledRun } from "./installed-preview.test-utils.mjs";
import { createInstalledPreview } from "./create-requested-foundation.mjs";
import { drainStorageFixture, waitForPreviewClosure } from "./preview-drain.test-utils.mjs";
import { closingOptions } from "./preview-shutdown.test-utils.mjs";
import { removingQueues } from "./preview-queue-removal.test-utils.mjs";
import { closePreviewApi, withdrawPreviewFrontend } from "./stop-preview-admission.mjs";
import { retirePreviewQueue } from "./retire-preview-queue.mjs";

export function installedShutdown() {
  const { suite, sandbox, forPr } = installedSandbox({ recordCalls: false });
  const journals = timedRecordWorld({ recordCalls: false });
  const start = async (number = 1) => {
    const run = forPr(number);
    assert.equal((await createInstalledPreview(run.options)).state, "publishing-configured");
    const pr = suite.world.prs.get(number);
    const published = publishedInstalledRun(run);
    const current = drainStorageFixture(published, pr, run.desired, closingOptions(published), { recordCalls: false });
    const { options } = current;
    const stop = async () => {
      assert.deepEqual(await withdrawPreviewFrontend(options), { state: "frontend-withdrawn" });
      assert.deepEqual(await closePreviewApi(options), { state: "api-closed" });
    };
    const drain = async () => {
      await stop();
      for (const topic of previewQueueTopics) {
        assert.deepEqual(await retirePreviewQueue(options), { state: "enqueue-revoked", topic });
      }
      assert.deepEqual(await recordPreviewDrain(options), { state: "drain-recorded" });
    };
    const remove = async (merged) => {
      current.close(merged);
      await waitForPreviewClosure(pr);
      return removingQueues(current, sandbox, journals);
    };
    return extendFixture(current, {
      stop,
      drain,
      remove,
      installation: run.record,
      secret: () => sandbox.sandbox.secrets.get(run.record.identity.name),
    });
  };
  return { start, suite, sandbox, journals };
}
