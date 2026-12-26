import type { ReservationPayment } from "@deskohub/workspace-admin-api";
import { eq, type SQL } from "drizzle-orm";
import { Match } from "effect";
import { reservationSettlement } from "../../reservation/backend/reservation-settlement";

/**
 * Selects `workspace_reservations` rows paid the way `payment` names.
 * `individual` is the account history's `paid` settlement. A Dotypos
 * reservation Workspace didn't book has no row and never matches.
 */
export const reservationPaymentCondition = (payment: ReservationPayment): SQL =>
  Match.value(payment).pipe(
    Match.when("individual", () => eq(reservationSettlement, "paid")),
    Match.exhaustive
  );
