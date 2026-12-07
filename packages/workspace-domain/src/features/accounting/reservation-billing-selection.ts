import { makeBillingIdentitySchemas } from "./billing-identity-schema";
import { makeReservationBillingSelectionSchema } from "./reservation-billing-selection-schema";

/** The billing a buyer chose for an order, with the shared identity rules. */
export const reservationBillingSelectionSchema =
  makeReservationBillingSelectionSchema(makeBillingIdentitySchemas());

export type ReservationBillingSelection =
  typeof reservationBillingSelectionSchema.Type;

export const defaultReservationBillingSelection = {
  purpose: "personal",
  invoice: "none",
} as const satisfies ReservationBillingSelection;
