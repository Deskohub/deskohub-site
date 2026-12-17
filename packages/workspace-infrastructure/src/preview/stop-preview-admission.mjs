// Protected offline entry points only. No caller-supplied policy, identity,
// deployment, receipt, or phase can advance a dispatch to another step.
import * as Redacted from "effect/Redacted";
import {
  copyClosureDispatch, inspectPreviewDrain, prepareAdmissionWithdrawal,
} from "../../../../.github/actions/workspace-backend-preview/closure-controller.mjs";
import { unknown } from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { applyGrantRetirement, applyUpdatedGrantRetirement } from "./preview-grant-retirement.ts";

const unconfirmed = () => unknown("admission-unconfirmed");

async function withdraw(input, action) {
  try {
    const options = copyClosureDispatch(input);
    const step = await prepareAdmissionWithdrawal(options, action);
    if (step.state !== "prepared") return step;
    const result = await (step.updated === true ? applyUpdatedGrantRetirement : applyGrantRetirement)({
      action, bindings: step.bindings, publishing: step.publishing, policyEtag: step.policyEtag,
      generations: step.generations, authorize: step.authorize,
      accessToken: Redacted.make(options.sandboxAccessToken), request: options.request,
    });
    const confirmation = result && await step.confirm(result);
    // A lost write or changed head cannot make a stranded task safe.
    if (confirmation?.state === "alert") return confirmation;
    if (confirmation?.state === "frontend-withdrawn" || confirmation?.state === "api-closed") return confirmation;
    const drain = await inspectPreviewDrain(options);
    return drain.state === "alert" ? drain : unconfirmed();
  } catch {
    return unconfirmed();
  }
}

export const withdrawPreviewFrontend = (input) => withdraw(input, "frontend");
export const closePreviewApi = (input) => withdraw(input, "api");
