import { Schema } from "effect";
import {
  type AdministrationActor,
  administrationSources,
} from "../administrators/administration-source";

export const invoiceIdSchema = Schema.String.check(Schema.isUUID())
  .pipe(Schema.brand("InvoiceId"))
  .annotate({
    identifier: "InvoiceId",
    description:
      "Client-generated invoice id protected by database uniqueness.",
  });

export type InvoiceId = typeof invoiceIdSchema.Type;

export const invoiceVariableSymbolSchema = Schema.Trim.check(
  Schema.isPattern(/^\d{1,10}$/)
)
  .pipe(Schema.brand("InvoiceVariableSymbol"))
  .annotate({
    identifier: "InvoiceVariableSymbol",
    description: "Czech variable symbol: one through ten decimal digits.",
  });
export type InvoiceVariableSymbol = typeof invoiceVariableSymbolSchema.Type;

export const manualInvoiceProvenanceSchema = Schema.Struct({
  source: Schema.Literals(administrationSources),
  /**
   * The issuing administrator's login email. Invoices issued before
   * administrator accounts hold a Basic-auth username instead.
   */
  actor: Schema.Trim.check(Schema.isNonEmpty(), Schema.isMaxLength(255)),
});
export type ManualInvoiceProvenance = typeof manualInvoiceProvenanceSchema.Type;

/** The administrator account issuing a manual invoice, and through what. */
export type ManualInvoiceIssuer = AdministrationActor;

export const toManualInvoiceProvenance = ({
  source,
  administrator,
}: ManualInvoiceIssuer): ManualInvoiceProvenance => ({
  source,
  actor: administrator.email,
});

export const manualInvoiceLineSchema = Schema.Struct({
  description: Schema.NonEmptyString,
  price: Schema.String,
});
