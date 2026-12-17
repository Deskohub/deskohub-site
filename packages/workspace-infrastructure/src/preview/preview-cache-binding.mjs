import { Effect } from "effect";
import { previewUpdatedProbeBinding } from "./preview-environment-target.ts";
import { readProbedPreview } from "./probed-preview.mjs";

// Protected controller only. Keep the approved origin beside its exact
// deployment. Do not log this configuration or send it as a task payload.
export async function readPreviewCacheBinding(input) {
  try {
    const current = await readProbedPreview(input);
    if (current?.state !== "probed") return;
    const { bindings, expected: { deploymentOrigin } } = current.publication.target;
    const { expected } = await Effect.runPromise(previewUpdatedProbeBinding(bindings, deploymentOrigin));
    const deployment = Object.freeze({ id: expected.deploymentId, origin: deploymentOrigin });
    return Object.freeze({ expected: Object.freeze(expected), deployment });
  } catch {
    return undefined;
  }
}
