// Plan, Apply and the state adapter must agree on every service's prior
// state. An ordinary removal cannot be switched to an updated rollout by
// supplying an option, a role list or a map of permitted rows.
import {
  onlyRetainedResources,
  onlyUpdatedRetainedResources,
} from "./preview-first-deploy";
import {
  makePreviewDeliveryRetirementState,
  makePreviewGrantRetirementState,
  makePreviewQueueRemovalState,
  makeUpdatedDeliveryRetirementState,
  makeUpdatedGrantRetirementState,
  makeUpdatedQueueRemovalState,
} from "./preview-grant-retirement-state";

export const initialRetirementRows = Object.freeze({
  serviceStatus: "created" as const,
  grant: makePreviewGrantRetirementState,
  queue: makePreviewQueueRemovalState,
  delivery: makePreviewDeliveryRetirementState,
  retained: onlyRetainedResources,
});
export const updatedRetirementRows = Object.freeze({
  serviceStatus: "updated" as const,
  grant: makeUpdatedGrantRetirementState,
  queue: makeUpdatedQueueRemovalState,
  delivery: makeUpdatedDeliveryRetirementState,
  retained: onlyUpdatedRetainedResources,
});
export type RetirementRows =
  | typeof initialRetirementRows
  | typeof updatedRetirementRows;
