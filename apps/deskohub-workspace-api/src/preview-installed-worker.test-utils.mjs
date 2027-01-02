import assert from "node:assert/strict";
import { decodePreviewEnvironmentBinding } from "@deskohub/workspace-cloud-run/preview-environment-binding";
import {
  previewGenerationHeader,
  previewRpcPath,
} from "@deskohub/workspace-cloud-run/preview-generation";
import { migrationSample } from "@deskohub/workspace-infrastructure/src/preview/verify-preview-migration.test-utils.mjs";
import { previewCacheReceiver } from "../../deskohub-workspace/shared/rpc/preview-cache-receiver.ts";

/**
 * Synthetic frontend callback receiver for `taskWorker` tests in the API
 * package. Decodes only the gated frontend binding supplied by `taskWorker`
 * without importing the separately bootstrapped frontend runtime.
 */
export function syntheticFrontend({ binding, env, databaseUrl }, expire) {
  const decoded = decodePreviewEnvironmentBinding(binding);
  assert.ok(decoded);
  return {
    binding,
    expected: decoded.expected,
    deployment: decoded.deployment,
    receive: previewCacheReceiver(
      { expected: decoded.expected, deployment: decoded.deployment, databaseUrl, env },
      expire
    ),
  };
}

/** Reuse a published installed journey's exact read-only options and record. */
export function publishedTarget(journey) {
  const run = journey.publication.provisioned;
  const sample = migrationSample(run, journey.pr, journey.journal);
  return { sandbox: journey.sandbox, options: sample.options, record: run.record };
}

/** Invoke the simulated API's synthetic task-publication route with a generation header. */
export async function invokeApi(worker, generation = worker.generation) {
  const response = await worker.api.handler(
    new Request(`https://api.invalid${previewRpcPath}`, {
      method: "POST",
      headers: { [previewGenerationHeader]: generation },
    })
  );
  return response.status;
}
