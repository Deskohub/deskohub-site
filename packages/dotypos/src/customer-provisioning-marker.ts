import type { DotyposCustomer } from "./types";

const markerPrefix = "Deskohub Workspace provisioning ID: ";
const uuidSource =
  "[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const uuidPattern = new RegExp(`^${uuidSource}$`, "i");
const markerPattern = new RegExp(`^${markerPrefix}(${uuidSource})$`, "i");

export const isCustomerProvisioningId = (value: string): boolean =>
  uuidPattern.test(value);

const provisioningMarker = (provisioningId: string): string =>
  `${markerPrefix}${provisioningId.toLowerCase()}`;

/** Adds an exact-line marker while preserving any existing Dotypos note. */
export const appendCustomerProvisioningMarker = (
  internalNote: string | null | undefined,
  provisioningId: string
): string => {
  const marker = provisioningMarker(provisioningId);
  if (internalNote == null || internalNote === "") return marker;
  if (internalNote.split(/\r?\n/).includes(marker)) return internalNote;
  return `${internalNote}${internalNote.endsWith("\n") ? "" : "\n"}${marker}`;
};

/** Reads valid provisioning UUIDs from exact marker lines in a customer note. */
export const customerProvisioningIds = (
  customer: Pick<DotyposCustomer, "internalNote">
): readonly string[] => {
  const ids = new Set<string>();
  for (const line of customer.internalNote?.split(/\r?\n/) ?? []) {
    const match = markerPattern.exec(line);
    const id = match?.[1];
    if (id) ids.add(id.toLowerCase());
  }
  return [...ids];
};

export const hasCustomerProvisioningMarker = (
  customer: Pick<DotyposCustomer, "internalNote">,
  provisioningId: string
): boolean =>
  isCustomerProvisioningId(provisioningId) &&
  customerProvisioningIds(customer).includes(provisioningId.toLowerCase());
