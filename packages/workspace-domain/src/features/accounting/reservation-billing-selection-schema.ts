import { Schema } from "effect";
import type { makeBillingIdentitySchemas } from "./billing-identity-schema";

export const makeReservationBillingSelectionSchema = ({
  invoiceBuyerAddressSchema,
  businessInvoiceBuyerSchema,
}: Pick<
  ReturnType<typeof makeBillingIdentitySchemas>,
  "invoiceBuyerAddressSchema" | "businessInvoiceBuyerSchema"
>) =>
  Schema.Union([
    Schema.Struct({
      purpose: Schema.Literal("personal"),
      invoice: Schema.Literal("none"),
    }),
    Schema.Struct({
      purpose: Schema.Literal("personal"),
      invoice: Schema.Literal("requested"),
      address: invoiceBuyerAddressSchema,
    }),
    Schema.Struct({
      purpose: Schema.Literal("business"),
      invoice: Schema.Literal("required"),
      buyer: businessInvoiceBuyerSchema,
    }),
  ]).annotate({
    identifier: "ReservationBillingSelection",
    description:
      "Customer-declared reservation purpose and its immutable invoice instruction.",
  });
