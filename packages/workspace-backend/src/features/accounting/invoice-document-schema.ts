import { invoiceNumberSchema } from "@deskohub/workspace-domain/features/accounting/invoice";
import {
  invoiceIdSchema,
  invoiceVariableSymbolSchema,
  manualInvoiceLineSchema,
  manualInvoiceProvenanceSchema,
} from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import { workspaceCurrencyCodeSchema } from "@deskohub/workspace-domain/shared/money/currencies";
import {
  instantStringSchema,
  plainDateStringSchema,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { Schema } from "effect";
import {
  accountingDocumentIdentitySchema,
  coworkAccountingDocumentSnapshotSchema,
  meetingRoomAccountingDocumentSnapshotSchema,
  officeAccountingDocumentSnapshotSchema,
  passPurchaseAccountingSnapshotSchema,
  tableAccountingDocumentSnapshotSchema,
} from "./accounting-document-snapshot-schema";

const storedInvoiceBillingTextSchema = Schema.Trim.check(Schema.isNonEmpty());
const storedInvoiceBuyerAddressSchema = Schema.Struct({
  line1: storedInvoiceBillingTextSchema,
  line2: Schema.optionalKey(storedInvoiceBillingTextSchema),
  city: storedInvoiceBillingTextSchema,
  postalCode: storedInvoiceBillingTextSchema,
  country: storedInvoiceBillingTextSchema,
});
/** The buyer an issued accounting document stores. */
export const storedInvoiceBuyerSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("person"),
    legalName: storedInvoiceBillingTextSchema,
    address: storedInvoiceBuyerAddressSchema,
  }),
  Schema.Struct({
    kind: Schema.Literal("business"),
    legalName: storedInvoiceBillingTextSchema,
    companyId: storedInvoiceBillingTextSchema.pipe(
      Schema.brand("CompanyRegistrationId")
    ),
    vatId: Schema.optionalKey(
      storedInvoiceBillingTextSchema.pipe(Schema.brand("VatRegistrationId"))
    ),
    address: storedInvoiceBuyerAddressSchema,
  }),
]);

const invoiceGenerationProvenanceSchema = Schema.Struct({
  system: Schema.Literal("deskohub-workspace"),
  generatedAt: instantStringSchema,
});

/** The supplier an issued accounting document stores. */
export const invoiceSupplierSchema = Schema.Struct({
  ...accountingDocumentIdentitySchema.fields.supplier.fields,
  commercialRegister: Schema.optional(
    Schema.Struct({
      court: Schema.NonEmptyString,
      section: Schema.NonEmptyString,
      file: Schema.NonEmptyString,
    })
  ),
});

const invoiceIdentitySchema = Schema.Struct({
  ...accountingDocumentIdentitySchema.fields,
  buyer: storedInvoiceBuyerSchema,
  supplier: invoiceSupplierSchema,
  paymentAttemptId: Schema.NonEmptyString,
  invoiceNumber: invoiceNumberSchema,
  issuedAt: instantStringSchema,
  fulfilledAt: Schema.optional(instantStringSchema),
  paidAt: Schema.optional(instantStringSchema),
  provenance: Schema.optionalKey(
    Schema.Struct({
      ...invoiceGenerationProvenanceSchema.fields,
      source: Schema.Literals(["reservation-request", "post-order-link"]),
    })
  ),
});

const coworkInvoiceDocumentSchema = Schema.Struct({
  ...invoiceIdentitySchema.fields,
  reservation: coworkAccountingDocumentSnapshotSchema.fields.reservation,
  quote: coworkAccountingDocumentSnapshotSchema.fields.quote,
});

const meetingRoomInvoiceDocumentSchema = Schema.Struct({
  ...invoiceIdentitySchema.fields,
  reservation: meetingRoomAccountingDocumentSnapshotSchema.fields.reservation,
  quote: meetingRoomAccountingDocumentSnapshotSchema.fields.quote,
});

const officeInvoiceDocumentSchema = Schema.Struct({
  ...invoiceIdentitySchema.fields,
  reservation: officeAccountingDocumentSnapshotSchema.fields.reservation,
  quote: officeAccountingDocumentSnapshotSchema.fields.quote,
});

const tableInvoiceDocumentSchema = Schema.Struct({
  ...invoiceIdentitySchema.fields,
  reservation: tableAccountingDocumentSnapshotSchema.fields.reservation,
  quote: tableAccountingDocumentSnapshotSchema.fields.quote,
});

const manualInvoiceDocumentIdentitySchema = Schema.Struct({
  documentKind: Schema.Literal("manual"),
  invoiceId: invoiceIdSchema,
  dotyposCustomerId: accountingDocumentIdentitySchema.fields.dotyposCustomerId,
  locale: accountingDocumentIdentitySchema.fields.locale,
  supplier: invoiceIdentitySchema.fields.supplier,
  buyer: storedInvoiceBuyerSchema,
  delivery: Schema.Struct({ email: Schema.NonEmptyString }),
  invoiceNumber: invoiceNumberSchema,
  issuedAt: instantStringSchema,
  serviceDate: plainDateStringSchema,
  currency: workspaceCurrencyCodeSchema,
  variableSymbol: invoiceVariableSymbolSchema,
  lines: Schema.Array(manualInvoiceLineSchema).check(Schema.isMinLength(1)),
  total: Schema.String,
  provenance: Schema.Struct({
    ...manualInvoiceProvenanceSchema.fields,
    ...invoiceGenerationProvenanceSchema.fields,
  }),
});

export const manualInvoiceDocumentSchema = Schema.Union([
  Schema.Struct({
    ...manualInvoiceDocumentIdentitySchema.fields,
    payment: Schema.Struct({
      status: Schema.Literal("paid"),
      date: plainDateStringSchema,
    }),
  }),
  Schema.Struct({
    ...manualInvoiceDocumentIdentitySchema.fields,
    dueDate: plainDateStringSchema,
  }),
]);
export type ManualInvoiceDocument = typeof manualInvoiceDocumentSchema.Type;

export const entryPackInvoiceDocumentSchema = Schema.Struct({
  documentKind: Schema.Literal("pass-purchase"),
  orderId: passPurchaseAccountingSnapshotSchema.fields.orderId,
  dotyposCustomerId: invoiceIdentitySchema.fields.dotyposCustomerId,
  locale: invoiceIdentitySchema.fields.locale,
  supplier: invoiceSupplierSchema,
  buyer: storedInvoiceBuyerSchema,
  delivery: passPurchaseAccountingSnapshotSchema.fields.delivery,
  paymentAttemptId: invoiceIdentitySchema.fields.paymentAttemptId,
  invoiceNumber: invoiceNumberSchema,
  issuedAt: instantStringSchema,
  serviceDate: plainDateStringSchema,
  payment: Schema.Struct({
    status: Schema.Literal("paid"),
    date: plainDateStringSchema,
  }),
  currency: workspaceCurrencyCodeSchema,
  variableSymbol: invoiceVariableSymbolSchema,
  lines: manualInvoiceDocumentIdentitySchema.fields.lines,
  total: Schema.String,
  provenance: invoiceGenerationProvenanceSchema,
});

export type EntryPackInvoiceDocument =
  typeof entryPackInvoiceDocumentSchema.Type;

export const invoiceDocumentSchema = Schema.Union([
  coworkInvoiceDocumentSchema,
  meetingRoomInvoiceDocumentSchema,
  officeInvoiceDocumentSchema,
  tableInvoiceDocumentSchema,
  manualInvoiceDocumentSchema,
  entryPackInvoiceDocumentSchema,
]).annotate({
  identifier: "InvoiceDocument",
  description:
    "Immutable facts of an issued invoice, independent of mutable customer data.",
});

export type InvoiceDocument = typeof invoiceDocumentSchema.Type;

export const isManualInvoiceDocument = (
  document: InvoiceDocument
): document is ManualInvoiceDocument =>
  "documentKind" in document && document.documentKind === "manual";

export const isEntryPackInvoiceDocument = (
  document: InvoiceDocument
): document is EntryPackInvoiceDocument =>
  "documentKind" in document && document.documentKind === "pass-purchase";

export type ReservationInvoiceDocument = Exclude<
  InvoiceDocument,
  ManualInvoiceDocument | EntryPackInvoiceDocument
>;

export const isLineItemInvoiceDocument = (
  document: InvoiceDocument
): document is ManualInvoiceDocument | EntryPackInvoiceDocument =>
  "documentKind" in document;

export const decodeInvoiceDocument = Schema.decodeUnknownEffect(
  invoiceDocumentSchema,
  { onExcessProperty: "error" }
);
