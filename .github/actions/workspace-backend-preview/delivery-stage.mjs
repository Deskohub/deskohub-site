// Take one cut through the canonical Alchemy declaration. Every reader
// must agree on which rows remain after the last completed step.
import {
  previewAccountLogicalIds, previewDeliveryStep, previewDeliverySteps,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";

const ids = (steps) => steps.flatMap(({ rows }) => rows.map(({ logicalId }) => logicalId));

export function deliveryStage(afterStep) {
  const step = previewDeliveryStep(afterStep);
  if (!step && afterStep !== null) return;
  const next = step ? previewDeliverySteps.indexOf(step) + 1 : 0;
  const removed = new Set(ids(previewDeliverySteps.slice(0, next)));
  const remaining = ids(previewDeliverySteps.slice(next));
  const roles = Object.keys(previewAccountLogicalIds).filter((role) => !removed.has(previewAccountLogicalIds[role]));
  return { removed, remaining, roles };
}
