import { Schema } from "effect";
import { instantFromIsoStringSchema } from "../../shared/utils/temporal";
import { workspaceReservationIdSchema } from "../reservation/persistence-contracts";
import {
  reservationAvailabilityResults,
  reservationPrePaymentOutcomes,
} from "../reservation/reservation-analytics";
import { checkoutAttemptIdSchema } from "./checkout-identifiers";

export const preparePayStateAnalyticsSchema = Schema.Array(
  Schema.Union([
    Schema.TaggedStruct("ReservationStarted", {
      reservationId: workspaceReservationIdSchema,
      timestamp: instantFromIsoStringSchema,
    }),
    Schema.TaggedStruct("AvailabilityResult", {
      checkoutAttemptId: checkoutAttemptIdSchema,
      result: Schema.Literals(reservationAvailabilityResults),
      timestamp: instantFromIsoStringSchema,
    }),
    Schema.TaggedStruct("PrePaymentOutcome", {
      checkoutAttemptId: checkoutAttemptIdSchema,
      outcome: Schema.Literals(reservationPrePaymentOutcomes),
      timestamp: instantFromIsoStringSchema,
    }),
  ])
);
