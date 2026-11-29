import {
  type StoredWorkspaceReservationDetails,
  type WorkspaceReservationId,
  workspaceReservationIdSchema,
} from "@deskohub/workspace-domain/features/reservation/persistence-contracts";

export {
  type StoredWorkspaceReservationDetails,
  storedWorkspaceReservationDetailsSchema,
  type WorkspaceReservationId,
  workspaceReservationIdSchema,
} from "@deskohub/workspace-domain/features/reservation/persistence-contracts";

import { Match } from "effect";
import type { OrderId } from "@/features/order";
import type { NormalizedCoworkReservationOrder } from "@/features/reservation/cowork-reservation";
import { getStoredCoworkReservationDetails } from "@/features/reservation/cowork-reservation-product";
import { getStoredMeetingRoomReservationDetails } from "@/features/reservation/meeting-room-reservation";
import { getStoredOfficeReservationDetails } from "@/features/reservation/office-reservation";
import type { ReservationOrderData } from "@/features/reservation/reservation-order";
import { getStoredTableReservationDetails } from "@/features/reservation/table-reservation";

export const getStoredWorkspaceReservationDetails = (
  // Historical recovery paths pass full normalized orders, so every stored
  // cowork tier stays decodable here even though public order issuance only
  // produces the saleable offers.
  reservation:
    | NormalizedCoworkReservationOrder
    | Exclude<ReservationOrderData, { readonly kind: "cowork" }>
): StoredWorkspaceReservationDetails =>
  Match.value(reservation).pipe(
    Match.discriminatorsExhaustive("kind")({
      cowork: getStoredCoworkReservationDetails,
      "meeting-room": getStoredMeetingRoomReservationDetails,
      office: getStoredOfficeReservationDetails,
      table: getStoredTableReservationDetails,
    })
  );

/**
 * The ID of the order a standalone reservation is mirrored into, read from the
 * reservation ID's shape: the database mirrors each standalone reservation into
 * a `reservation` order with the same UUID. Unlimited-pass days and
 * review-sandbox samples have no order and no UUID, so they find none. A UUID
 * alone doesn't prove the order exists (a review-account hold has none), so
 * lookups by the found ID can still find nothing.
 */
export { findReservationOrderId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";

/** The reservation ID carried by an order already known to be a reservation. */
export const reservationIdForOrder = (
  orderId: OrderId
): WorkspaceReservationId => workspaceReservationIdSchema.make(orderId);
