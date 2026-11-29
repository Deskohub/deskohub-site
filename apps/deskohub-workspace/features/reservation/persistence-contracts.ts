import {
  type WorkspaceReservationId,
  workspaceReservationIdSchema,
} from "@deskohub/workspace-domain/features/reservation/persistence-contracts";

export {
  type StoredWorkspaceReservationDetails,
  storedWorkspaceReservationDetailsSchema,
  type WorkspaceReservationId,
  workspaceReservationIdSchema,
} from "@deskohub/workspace-domain/features/reservation/persistence-contracts";

import type { OrderId } from "@/features/order";

/**
 * The ID of the order a standalone reservation is mirrored into, read from the
 * reservation ID's shape: the database mirrors each standalone reservation into
 * a `reservation` order with the same UUID. Unlimited-pass days and
 * review-sandbox samples have no order and no UUID, so they find none. A UUID
 * alone doesn't prove the order exists (a review-account hold has none), so
 * lookups by the found ID can still find nothing.
 */
export { findReservationOrderId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
export { getStoredWorkspaceReservationDetails } from "@deskohub/workspace-domain/features/reservation/stored-reservation-details";

/** The reservation ID carried by an order already known to be a reservation. */
export const reservationIdForOrder = (
  orderId: OrderId
): WorkspaceReservationId => workspaceReservationIdSchema.make(orderId);
