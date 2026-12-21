// After the queues have gone, identify one remaining delivery step or
// report that the registry is ready for its separate review.
import { isDeepStrictEqual } from "node:util";
import {
  previewDeliveryStep,
  previewDeliverySteps,
  previewQueueTopics,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { sampleClosedDrain } from "./closure-controller.mjs";
import { sameHistory, verifiedDelivery } from "./delivery-controller.mjs";
import { recordDeliveryStep } from "./delivery-record.mjs";
import { closureSummary, drainReviewOutcomes } from "./drain-review-outcomes.mjs";
import { deliveryReviewInput } from "./preview-review-input.mjs";
import { imageRepositoryStepId, recordRetirementStepIds } from "./retirement-record.mjs";

const { unverified, safeAlert, safeWait } = drainReviewOutcomes("delivery-step-unverified");
const lastDeliveryStep = previewDeliverySteps.at(-1).id;
const observation = ({ snapshot, queues, progress, target, stage, scope }) => ({
  snapshot,
  queues,
  progress,
  target,
  stage,
  approval: scope.approval,
  publication: scope.publication,
  installation: scope.installation,
  stopTarget: scope.stopTarget,
});

const sameVerified = (first, second) =>
  !!first && !!second && isDeepStrictEqual(observation(first), observation(second));

const atRegistryBoundary = ({ progress, scope, stage }) => {
  const expectedCount =
    previewDeliverySteps.length + (scope.installation ? recordRetirementStepIds.length : 0);
  return (
    progress.next === imageRepositoryStepId &&
    progress.afterStep === lastDeliveryStep &&
    progress.completed.length === expectedCount &&
    isDeepStrictEqual(stage.generations, {}) &&
    stage.record === undefined
  );
};

const isNextDeliveryStep = (verified) => {
  const { next } = verified.progress;
  if (typeof next !== "string") return false;
  if (previewDeliveryStep(next)?.id === next) return true;
  return Boolean(
    verified.scope.installation &&
      recordRetirementStepIds.includes(next) &&
      recordDeliveryStep(verified),
  );
};

const allQueuesRemoved = ({ queues, snapshot }) =>
  queues.removed.length === previewQueueTopics.length &&
  previewQueueTopics.every((topic) => snapshot.queues?.[topic]?.state === "absent");

function advisoryOutcome(verified) {
  const closure = closureSummary(verified.snapshot.closure);
  if (!closure || !allQueuesRemoved(verified)) return unverified();
  const { merged, database } = closure;
  if (atRegistryBoundary(verified)) {
    return { state: "review-registry", merged, database };
  }
  if (isNextDeliveryStep(verified)) {
    return { state: "retire-delivery-step", step: verified.progress.next, merged, database };
  }
  return unverified();
}

async function verifyStable(context, snapshot) {
  const before = await verifiedDelivery(context, snapshot);
  const middle = await sampleClosedDrain(context);
  if (!before || !isDeepStrictEqual(snapshot, middle)) return { failed: middle };
  const again = await verifiedDelivery(context, middle);
  const after = await sampleClosedDrain(context);
  if (!sameVerified(before, again) || !isDeepStrictEqual(snapshot, after)) {
    return { failed: after };
  }
  if (!(await again.scope.verify(again.target.expected, () => sameHistory(again)))) {
    return { failed: await sampleClosedDrain(context) };
  }
  return { verified: again };
}

async function inspect(input) {
  const context = deliveryReviewInput(input);
  if (!context) return unverified();
  const snapshot = await sampleClosedDrain(context);
  if (snapshot.state === "alert") return safeAlert(snapshot);
  if (snapshot.state === "wait") return safeWait(snapshot);
  if (snapshot.state !== "planned" || snapshot.plan?.remove?.length !== 0) return unverified();
  const result = await verifyStable(context, snapshot);
  if (!result.verified) return safeAlert(result.failed);
  return advisoryOutcome(result.verified);
}

export const inspectPreviewDeliveryStep = (input) => inspect(input).catch(unverified);
