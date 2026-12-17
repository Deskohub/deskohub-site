// The protected controller supplies authorization for the verified marker.
// Only the stack chooses the topic, from the first surviving declaration.
import { previewRemovalRequest } from "./preview-removal-request.mjs";
import * as Redacted from "effect/Redacted";
import { removeNextQueue, finishQueueMarker } from "../../../../.github/actions/workspace-backend-preview/queue-removal-controller.mjs";
import { deleteDrainedPreviewQueue } from "../../../../.github/actions/workspace-backend-preview/queue-deletion.mjs";
import { finishPreviewQueueMarker, finishUpdatedQueueMarker } from "./preview-queue-removal-recovery.ts";
import { applyQueueRemovalPlan, applyUpdatedQueueRemoval } from "./preview-queue-removal.ts";

export const applyQueueRemoval = (input) => remove(input,applyQueueRemovalPlan);

async function remove(input,applyPlan) {
  try {
    const { request, accessToken, remaining, policyEtag, generations, bindings, authorize, recheck } = input;
    if (typeof authorize !== "function" || typeof recheck !== "function") return;
    const remove = (desired, topic, owned) => deleteDrainedPreviewQueue({
      desired, topic, accessToken: Redacted.value(accessToken), policyEtag,
      request: previewRemovalRequest(request, owned, recheck),
      authorize: async () => await authorize(owned) === true && await owned(),
    });
    return await applyPlan({ request, accessToken, remaining, policyEtag, generations, bindings, remove });
  } catch {
    return;
  }
}


// No credential or operation is taken from a PR. No workflow calls this.
export const removeNextPreviewQueue = (input) =>
  removeNextQueue(input, ({accessToken, updated, ...plan}) => remove({
    ...plan, accessToken: Redacted.make(accessToken),
  },updated === true ? applyUpdatedQueueRemoval : applyQueueRemovalPlan));

// A separate, state-only completion. Never enter the provider delete adapter.
export const finishInterruptedPreviewQueue = (input) =>
  finishQueueMarker(input, ({ accessToken, updated, ...step }) =>
    (updated === true ? finishUpdatedQueueMarker : finishPreviewQueueMarker)(
      { ...step, accessToken: Redacted.make(accessToken) }));
