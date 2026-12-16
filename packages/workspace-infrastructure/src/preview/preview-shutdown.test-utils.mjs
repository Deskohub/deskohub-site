import assert from "node:assert/strict";
import { createRequestedPublishingPreview } from "./create-requested-foundation.mjs";
import { closePreviewApi, withdrawPreviewFrontend } from "./stop-preview-admission.mjs";

export const closingOptions = (run) => ({
  ...run.options,
  authorizeShutdown: async () => true,
  verifyPublishersStopped: async () => true,
});

export const publishForDrain = async (run) => {
  const result = await createRequestedPublishingPreview(run.options);
  assert.equal(result.state, "publishing-configured");
};

export const stopForDrain = async (run) => {
  const options = closingOptions(run);
  assert.deepEqual(await withdrawPreviewFrontend(options), { state: "frontend-withdrawn" });
  assert.deepEqual(await closePreviewApi(options), { state: "api-closed" });
};
