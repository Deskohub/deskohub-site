// The same service rows survive admission, queue and worker changes.
// Their state must agree with the previously confirmed rollout.
import { previewServiceLogicalIds } from "@deskohub/workspace-cloud-run/preview-environment";
import type { RowObject } from "./preview-stage-objects";

export const interruptedMarkers: ReadonlyArray<string> = Object.freeze([
  "adopting",
  "adoptionBlocked",
  "propsIncomplete",
]);

export const isStandingRow = (row: RowObject) =>
  !Object.hasOwn(row, "old") &&
  interruptedMarkers.every((marker) => !Object.hasOwn(row, marker)) &&
  row.removalPolicy === "destroy";

const services: ReadonlySet<string> = new Set(
  Object.values(previewServiceLogicalIds)
);

export const statusAfterUpdate = (logicalId: string) =>
  services.has(logicalId) ? "updated" : "created";
export const settledAfterUpdate = (logicalId: string, row: RowObject) =>
  !services.has(logicalId) ||
  (row.resourceType === "GCP.Run.Service" && isStandingRow(row));
