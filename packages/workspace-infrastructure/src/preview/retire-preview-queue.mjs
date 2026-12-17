// Protected, offline continuation for one open PR. A verified publisher stop
// is an independent prerequisite. Never accept an externally selected queue,
// plan, generation or policy. There is no workflow or default transport.
import * as Redacted from "effect/Redacted";
import {
  copyClosureDispatch, createQueueGrantController, inspectPreviewDrain,
} from "../../../../.github/actions/workspace-backend-preview/closure-controller.mjs";
import { unknown } from "../../../../.github/actions/workspace-backend-preview/inventory-evidence.mjs";
import { applyGrantRetirement, applyUpdatedGrantRetirement } from "./preview-grant-retirement.ts";

const unconfirmed = () => unknown("retirement-unconfirmed");

async function finish(options, step) {
  const result = await (step.updated === true ? applyUpdatedGrantRetirement : applyGrantRetirement)({
    action: "queue",
    bindings: step.bindings, publishing: step.publishing, policyEtag: step.policyEtag,
    generations: step.generations, authorize: step.authorize,
    accessToken: Redacted.make(options.sandboxAccessToken), request: options.request,
  });
  const confirmation = result && await step.confirm(result);
  // Even a failed or ambiguous apply can coincide with stranded work.
  const drain = await inspectPreviewDrain(options);
  if (drain.state === "alert") return drain;
  if (confirmation?.state === "alert") return confirmation;
  if (drain.state === "wait" && drain.reason === "queue-draining") return drain;
  if (confirmation?.state !== "observed") return unconfirmed();
  const quiet = step.publishing.length === 1
    ? drain.state === "observed" && drain.queueGrants === "absent"
    : drain.state === "wait" && drain.reason === "enqueue-grants-remain";
  return quiet ? { state: "enqueue-revoked", topic: confirmation.topic } : unconfirmed();
}

export async function retirePreviewQueue(input) {
  try {
    const options = copyClosureDispatch(input);
    const controller = createQueueGrantController(options);
    if (!controller) return unconfirmed();
    const plan = await controller.planQueueGrantRemoval();
    if (plan.state !== "planned") return plan;
    const verified = await controller.recheckQueueGrantRemoval(plan);
    if (verified.state === "empty") return await inspectPreviewDrain(options);
    if (verified.state !== "verified") return verified;
    const step = await controller.prepareQueueRetirement(verified);
    if (step.state !== "prepared") return step;
    return await finish(options, step);
  } catch {
    return unconfirmed();
  }
}
