// The protected host chooses one inspection. Never follow a result into the next phase.
import { types } from "node:util";
import { inspectPreviewCleanupStep } from "../../../../.github/actions/workspace-backend-preview/inspect-cleanup-step.mjs";
import { inspectPreviewDeliveryStep } from "../../../../.github/actions/workspace-backend-preview/inspect-delivery-step.mjs";
import {
  copyDataFields,
  isObject,
  isPlainData,
  isString,
  refuse,
} from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import {
  shutdownReviewChecks,
  shutdownReviewInput,
} from "../../../../.github/actions/workspace-backend-preview/preview-review-input.mjs";
import { inspectQueueRemoval } from "../../../../.github/actions/workspace-backend-preview/queue-removal-controller.mjs";
import { planPreviewAdmission } from "./plan-preview-admission.mjs";
import { planPreviewDrain } from "./plan-preview-drain.mjs";
import { previewJobReaders } from "./review-preview-job.mjs";

const unconfigured = () => refuse("controller-unconfigured");
const inspections = new Map([
  ["admission", planPreviewAdmission],
  ["drain", planPreviewDrain],
  ["queues", inspectQueueRemoval],
  ["delivery", inspectPreviewDeliveryStep],
]);

export async function reviewPreviewShutdownJob(input, drivers) {
  try {
    if (!isPlainData(input) || !isObject(input) || types.isProxy(drivers)) return unconfigured();
    const { review, bindingJournalToken, ...fields } = input;
    const checks = shutdownReviewChecks(review);
    if (!checks || Object.hasOwn(fields, "phase") || checks.some(key => Object.hasOwn(fields, key))) {
      return unconfigured();
    }
    const host = copyDataFields(drivers, ["Client", "request", ...checks]);
    if (!host || Object.values(host).some(value => typeof value !== "function" || types.isProxy(value))) {
      return unconfigured();
    }

    // Only the protected drivers can supply the verification callbacks. Use
    // the closure connector without the open-PR process launcher or probe.
    const { Client, request, ...callbacks } = host;
    const { refusal, readers } = previewJobReaders({ ...fields, review: "closure" }, { Client, request });
    if (refusal) return refusal;
    const delegated = { ...readers, ...callbacks };
    if (Object.hasOwn(input, "bindingJournalToken")) delegated.bindingJournalToken = bindingJournalToken;

    const inspect = inspections.get(review) ?? inspectPreviewCleanupStep;
    if (inspect === inspectPreviewCleanupStep) delegated.phase = review;
    const validated = shutdownReviewInput(delegated, review);
    if (!validated) return unconfigured();
    const result = await inspect(validated);
    return isPlainData(result) && isObject(result) && isString(result.state) ? result : unconfigured();
  } catch {
    return unconfigured();
  }
}
