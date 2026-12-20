import { updatedRuntimeRecord } from "./preview-runtime-record.ts";
import { readProbedPreview } from "./probed-preview.mjs";

// Protected controller only. Keep the approved origin beside its exact
// deployment. Do not log this configuration or send it as a task payload.
export async function readPreviewRuntimeRecord(input) {
  try {
    const current = await readProbedPreview(input);
    if (current?.state !== "probed") return;
    const { bindings, expected: { deploymentOrigin } } = current.publication.target;
    return await updatedRuntimeRecord(bindings, deploymentOrigin);
  } catch {
    return undefined;
  }
}
