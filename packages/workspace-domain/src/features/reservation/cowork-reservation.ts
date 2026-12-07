import { workspaceSiteConstants } from "../../shared/utils/site-constants";
import type { WorkspaceCoworkProductTier } from "../checkout/product-catalog";
import { isCoworkOpenSpaceDayCutoffReached } from "./cowork-reservation-time";
import { type CoworkStay, canCoworkTierHaveOvernightStay } from "./cowork-stay";

/**
 * A cowork booking-input rule the customer broke, named by code so each
 * caller chooses its own wording: the booking form localizes it, backend
 * callers report the code.
 */
export type CoworkReservationIssue =
  | {
      readonly path: readonly ["date"];
      readonly code: "open-space-day-ended";
      readonly until: string;
    }
  | {
      readonly path: readonly ["stay"];
      readonly code: "overnight-stay-unavailable";
    };

export const getCoworkReservationDateIssues = (data: {
  readonly entryTier: WorkspaceCoworkProductTier;
  readonly date: string;
  readonly now?: Temporal.Instant;
}): readonly CoworkReservationIssue[] => {
  const until = workspaceSiteConstants.openingHours.openSpaceUsableUntil;
  return until != null && isCoworkOpenSpaceDayCutoffReached(data)
    ? [{ path: ["date"], code: "open-space-day-ended", until }]
    : [];
};

export const getCoworkReservationStayIssues = (data: {
  readonly entryTier: WorkspaceCoworkProductTier;
  readonly stay?: CoworkStay | undefined;
}): readonly CoworkReservationIssue[] =>
  data.stay === "overnight" && !canCoworkTierHaveOvernightStay(data.entryTier)
    ? [{ path: ["stay"], code: "overnight-stay-unavailable" }]
    : [];
