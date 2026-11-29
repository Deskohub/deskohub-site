import { Schema } from "effect";
import { instantFromIsoStringSchema } from "../../shared/utils/temporal";
import { workspaceReservationIdSchema } from "../reservation/persistence-contracts";

export const reservationHoldCleanupScheduleSchema = Schema.Struct({
  orderId: workspaceReservationIdSchema,
  reservationHoldExpiresAt: instantFromIsoStringSchema,
});

export type ReservationHoldCleanupSchedule =
  typeof reservationHoldCleanupScheduleSchema.Type;
