import { Schema } from "effect";
import { Rpc, RpcGroup, RpcMiddleware } from "effect/rpc";
import { accountRefusalFields } from "./account";
import { CallerContext, RequireCustomer } from "./caller";

/**
 * The session has no active account whose invoices it may see: signed out,
 * no linked Dotypos customer, a review account, or deletion pending.
 */
export class CustomerInvoicesUnavailable extends Schema.TaggedError<CustomerInvoicesUnavailable>()(
  "CustomerInvoicesUnavailable",
  accountRefusalFields
) {}

/**
 * No invoice of the account's customer has this id, or, for its corrective
 * document, the invoice isn't cancelled. Another customer's invoice answers
 * the same.
 */
export class CustomerInvoiceNotFound extends Schema.TaggedError<CustomerInvoiceNotFound>()(
  "CustomerInvoiceNotFound",
  {}
) {}

/** The account or its invoices couldn't be read; only the fixed step code. */
export class CustomerInvoicesLoadFailed extends Schema.TaggedError<CustomerInvoicesLoadFailed>()(
  "CustomerInvoicesLoadFailed",
  {
    code: Schema.Literals([
      "account.authority",
      "invoice.read",
      "corrective-document.read",
    ]),
  }
) {}

export const CustomerInvoiceRequest = Schema.Struct({
  invoiceId: Schema.String,
});

export const CustomerPartialCreditRequest = Schema.Struct({
  invoiceId: Schema.String,
  creditNoteId: Schema.String,
});

/**
 * Per-RPC opt-in header sent by websites that decode extended invoice and
 * corrective-document fields (`partialCredits`, `customer_withdrawal` cause,
 * `eventAt`, `priorCorrectiveDocumentNumbers`, omitted `provenance.actor`).
 * Older websites omit it and receive the previous release's strict wire shape;
 * older backends ignore the unknown header and return that same strict shape.
 */
export const customerInvoiceRecordFormatHeader =
  "x-deskohub-customer-invoice-format";
export const extendedCustomerInvoiceRecordFormat = "extended";

const CustomerInvoiceFailure = Schema.Union([
  CustomerInvoicesUnavailable,
  CustomerInvoicesLoadFailed,
]);

const CustomerDocumentFailure = Schema.Union([
  CustomerInvoicesUnavailable,
  CustomerInvoiceNotFound,
  CustomerInvoicesLoadFailed,
]);

/** The last middleware runs first, before CallerContext reads a session. */
export class RequireCustomerInvoiceHost extends RpcMiddleware.Service<RequireCustomerInvoiceHost>()(
  "@deskohub/workspace-rpc/RequireCustomerInvoiceHost",
  {
    error: CustomerInvoicesLoadFailed,
  }
) {}

/**
 * The signed-in customer's own issued invoice records, which the website
 * presents and renders. Records travel as the backend's stored JSON form.
 */
export class CustomerInvoicesRpcs extends RpcGroup.make(
  Rpc.make("CustomerInvoices.list", {
    success: Schema.Array(Schema.JsonObject),
    error: CustomerInvoiceFailure,
  }).middleware(RequireCustomer),
  Rpc.make("CustomerInvoices.invoice", {
    payload: CustomerInvoiceRequest,
    success: Schema.JsonObject,
    error: CustomerDocumentFailure,
  }).middleware(RequireCustomer),
  Rpc.make("CustomerInvoices.correctiveDocument", {
    payload: CustomerInvoiceRequest,
    success: Schema.JsonObject,
    error: CustomerDocumentFailure,
  }).middleware(RequireCustomer),
  Rpc.make("CustomerInvoices.partialCreditDocument", {
    payload: CustomerPartialCreditRequest,
    success: Schema.JsonObject,
    error: CustomerDocumentFailure,
  }).middleware(RequireCustomer)
)
  .middleware(CallerContext)
  .middleware(RequireCustomerInvoiceHost) {}
