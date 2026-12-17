// Offline only. Each dispatch selects one fixed retirement path. Keep
// admission and every queue grant in the previous head's Alchemy stack.
import * as Redacted from "effect/Redacted";
import { retireForPreviewChange } from "../../../../.github/actions/workspace-backend-preview/preview-change-controller.mjs";
import { applyGrantRetirement, applyUpdatedGrantRetirement } from "./preview-grant-retirement.ts";

export { inspectSupersededPreview } from "../../../../.github/actions/workspace-backend-preview/preview-change-controller.mjs";

const apply = ({ sandboxAccessToken, request }, action, step) =>
  (step.updated === true ? applyUpdatedGrantRetirement : applyGrantRetirement)({
    action, bindings: step.bindings, publishing: step.publishing, policyEtag: step.policyEtag,
    generations: step.generations, authorize: step.authorize,
    accessToken: Redacted.make(sandboxAccessToken), request,
  });

export const withdrawSupersededFrontend = (input) => retireForPreviewChange(input, "frontend", apply);
export const closeSupersededApi = (input) => retireForPreviewChange(input, "api", apply);
export const retireSupersededQueue = (input) => retireForPreviewChange(input, "queue", apply);
