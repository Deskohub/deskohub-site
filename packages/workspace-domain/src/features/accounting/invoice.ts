import { Schema } from "effect";
import { workspaceSiteConstants } from "../../shared/utils/site-constants";
import {
  type InvoiceVariableSymbol,
  invoiceVariableSymbolSchema,
} from "./manual-invoice";

/**
 * The invoice number is interpolated into the Content-Disposition download
 * filename, so only the characters the numbering generator and legacy
 * numbers use are representable; quotes, separators, and control characters
 * can never break the header.
 */
export const invoiceNumberSchema = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[A-Za-z0-9/-]+$/)),
  Schema.brand("InvoiceNumber")
).annotate({
  identifier: "InvoiceNumber",
  description: "Deskohub invoice number.",
});

export type InvoiceNumber = typeof invoiceNumberSchema.Type;

const decodeInvoiceNumber = Schema.decodeUnknownSync(invoiceNumberSchema);

/** The year whose invoice series numbers an invoice issued at `issuedAt`, in Prague time. */
export const getInvoiceNumberingYear = (issuedAt: Temporal.Instant) =>
  issuedAt.toZonedDateTimeISO(workspaceSiteConstants.location.timeZone).year;

export const formatInvoiceNumber = (input: {
  readonly year: number;
  readonly sequence: number;
}): InvoiceNumber => {
  if (
    !Number.isInteger(input.year) ||
    !Number.isInteger(input.sequence) ||
    input.sequence < 1
  ) {
    throw new RangeError("Invoice number components are outside their range.");
  }

  return decodeInvoiceNumber(
    `WS-FV-${input.year}-${input.sequence.toString().padStart(6, "0")}`
  );
};

export const getInvoiceVariableSymbol = (
  invoiceNumber: InvoiceNumber
): InvoiceVariableSymbol =>
  invoiceVariableSymbolSchema.make(invoiceNumber.replace(/\D/g, "").slice(-10));
