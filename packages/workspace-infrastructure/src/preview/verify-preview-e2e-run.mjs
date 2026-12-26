// Recompute at both trusted job boundaries. This returns neither the worker
// credentials nor the coordinator connection to the checkout running tests.
import { unknown } from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { verifyPublishedRecord } from "./verify-published-record.mjs";
import { readPreviewRun } from "../../../../.github/actions/workspace-backend-preview/preview-run-authority.mjs";
import { probeUpdatedPreview } from "./preview-readiness.ts";
import { previewWriterCheck } from "./verify-preview-migration.mjs";

export async function verifyPreviewE2ERun(input) {
  try {
    const { sendFrontend } = input;
    const writer = previewWriterCheck(input);
    if (writer && typeof sendFrontend === "function") {
      const current = await readPreviewRun(input, verifyPublishedRecord);
      if (current) {
        const { target: { bindings, expected }, generation, flows, proof } = current;
        if (writer(expected.writerEndpoint) &&
            await probeUpdatedPreview(bindings, expected.deploymentOrigin, sendFrontend) === generation &&
            await current.stillCurrent() && writer(expected.writerEndpoint)) return { state: "verified", flows, proof };
      }
    }
  } catch {
    // Do not surface raw provider responses or connection details.
  }
  return unknown("run-unverified");
}
