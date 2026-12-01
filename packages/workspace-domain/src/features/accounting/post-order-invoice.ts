import { locales } from "@deskohub/i18n/paraglide/runtime";
import { Schema } from "effect";
import { workspaceReservationIdSchema } from "../reservation/persistence-contracts";
import { invoiceBuyerAddressSchema } from "./billing-identity.i18n";

const access = {
  locale: Schema.Literals(locales),
  orderId: workspaceReservationIdSchema,
};

export const postOrderInvoiceAddressFormSchema = Schema.Struct({
  address: invoiceBuyerAddressSchema,
});

export const managePostOrderInvoiceSchema = Schema.toStandardSchemaV1(
  Schema.Union([
    Schema.Struct({
      ...access,
      operation: Schema.Literal("create"),
      address: invoiceBuyerAddressSchema,
    }),
    Schema.Struct({ ...access, operation: Schema.Literal("resend") }),
  ])
);
