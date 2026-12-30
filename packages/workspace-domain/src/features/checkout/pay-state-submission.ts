import { Schema } from "effect";
import { orderIdSchema } from "../order/order";
import {
  normalizedMeetingRoomReservationOrderSchema,
  normalizedOfficeReservationOrderSchema,
  normalizedOpenSpaceCoworkReservationOrderSchema,
  normalizedReservedDeskCoworkReservationOrderSchema,
  normalizedTableReservationOrderSchema,
} from "../reservation/normalized-reservation-order";
import { reservationPeopleSchema } from "../reservation-invitees/reservation-people";
import { checkoutSummarySchema } from "./checkout-summary";
import {
  marketingConsentSourceRequiresConsent,
  preparePayStateCommonSchema,
} from "./prepare-pay-state-common.schema";

const reservation = Schema.Union([
  normalizedOpenSpaceCoworkReservationOrderSchema,
  normalizedReservedDeskCoworkReservationOrderSchema,
  normalizedMeetingRoomReservationOrderSchema,
  normalizedOfficeReservationOrderSchema,
  normalizedTableReservationOrderSchema,
]);

export const payStateSubmissionSchema = Schema.Struct({
  ...preparePayStateCommonSchema.fields,
  reservation,
  people: Schema.optionalKey(reservationPeopleSchema),
  entryPackId: Schema.optionalKey(orderIdSchema),
  displayedOfficePrice: Schema.optionalKey(checkoutSummarySchema),
  requireEntryPackQuote: Schema.optionalKey(Schema.Literal(true)),
}).check(marketingConsentSourceRequiresConsent);

export type PayStateSubmission = Omit<
  typeof payStateSubmissionSchema.Type,
  "marketingConsentSource"
> & { readonly marketingConsentSource?: "site_tool" | "customer_app" };
