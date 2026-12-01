import { Effect, Schema } from "effect";
import {
  businessInvoiceBuyerSchema,
  invoiceBuyerAddressSchema,
} from "./billing-identity.i18n";
import { makeReservationBillingSelectionSchema } from "./reservation-billing-selection-schema";

export const reservationBillingSelectionSchema =
  makeReservationBillingSelectionSchema({
    invoiceBuyerAddressSchema,
    businessInvoiceBuyerSchema,
  });

export type ReservationBillingSelection =
  typeof reservationBillingSelectionSchema.Type;
export type ReservationBillingSelectionInput =
  typeof reservationBillingSelectionSchema.Encoded;

export const defaultReservationBillingSelection = {
  purpose: "personal",
  invoice: "none",
} as const satisfies ReservationBillingSelection;

export const reservationBillingSelectionInputSchema =
  reservationBillingSelectionSchema.pipe(
    Schema.withDecodingDefaultKey(
      Effect.succeed(defaultReservationBillingSelection)
    ),
    Schema.withConstructorDefault(
      Effect.succeed(defaultReservationBillingSelection)
    )
  );

export const normalizedReservationBillingSelectionSchema = Schema.toType(
  reservationBillingSelectionSchema
).pipe(
  Schema.withDecodingDefaultKey(
    Effect.succeed(defaultReservationBillingSelection)
  ),
  Schema.withConstructorDefault(
    Effect.succeed(defaultReservationBillingSelection)
  )
);

export const emptyRequestedPersonalBillingSelection = {
  purpose: "personal",
  invoice: "requested",
  address: { line1: "", city: "", postalCode: "", country: "CZ" },
} as const satisfies ReservationBillingSelectionInput;

export const emptyBusinessBillingSelection = {
  purpose: "business",
  invoice: "required",
  buyer: {
    kind: "business",
    legalName: "",
    companyId: "",
    address: { line1: "", city: "", postalCode: "", country: "CZ" },
  },
} as const satisfies ReservationBillingSelectionInput;

export { getReservationInvoiceBuyer } from "./reservation-invoice-buyer";
