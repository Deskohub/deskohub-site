import {
  CustomerInvoiceNotFound,
  CustomerInvoicesLoadFailed,
  CustomerInvoicesRpcs,
  CustomerInvoicesUnavailable,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Schema } from "effect";
import { AccountingSnapshotKeyService } from "../accounting/accounting-snapshot-key.service";
import type { CorrectiveDocument } from "../accounting/corrective-document-schema";
import { correctiveDocumentSchema } from "../accounting/corrective-document-schema";
import type { Invoice } from "../accounting/invoice-record";
import { invoiceRecordSchema } from "../accounting/invoice-record-schema";
import { CustomerAccountLinkRepository } from "./backend/customer-account-link.repository";
import {
  type CustomerInvoiceLoadFailureCode,
  CustomerInvoiceNotFoundError,
  CustomerInvoiceRecords,
  CustomerInvoicesLoadError,
  CustomerInvoicesUnavailableError,
  failCustomerInvoicesLoad,
} from "./backend/customer-invoice-records";
import { rpcCurrentCustomerAccount } from "./backend/rpc-current-customer-account";

/** The RPC caller's own invoice records, re-authorized on every call. */
const customerInvoiceRecords = CustomerInvoiceRecords.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      rpcCurrentCustomerAccount,
      CustomerAccountLinkRepository.Default,
      AccountingSnapshotKeyService.Default
    )
  )
);

const loadCode = (code: CustomerInvoiceLoadFailureCode) => {
  if (code === "account.authority") return code;
  if (code === "corrective-document.read" || code === "corrective-document.pdf")
    return "corrective-document.read";
  return "invoice.read";
};

/**
 * The records' failures as their typed wire errors. Anything else, such as
 * records that couldn't be built, is a load failure of the account's
 * authority; nothing else crosses.
 */
const answerRefusal = (error: { readonly _tag: string }) => {
  if (error instanceof CustomerInvoicesUnavailableError) {
    return new CustomerInvoicesUnavailable({
      reason: error.account.reason,
      linkReason: error.account.linkReason,
    });
  }
  if (error instanceof CustomerInvoicesLoadError) {
    return new CustomerInvoicesLoadFailed({ code: loadCode(error.code) });
  }
  return new CustomerInvoicesLoadFailed({ code: "account.authority" });
};

/** A document's failures: the refusals, or another customer's or no invoice. */
const answerDocumentFailure = (error: { readonly _tag: string }) =>
  error instanceof CustomerInvoiceNotFoundError
    ? new CustomerInvoiceNotFound()
    : answerRefusal(error);

const toJsonObject = Schema.decodeUnknownEffect(Schema.JsonObject);

/** The stored JSON form a record travels in; an unencodable one fails to load. */
const encodeInvoice = (invoice: Invoice) =>
  Schema.encodeEffect(invoiceRecordSchema)(invoice).pipe(
    Effect.flatMap(toJsonObject),
    Effect.catch(() => failCustomerInvoicesLoad("invoice.read"))
  );

const encodeCorrectiveDocument = (document: CorrectiveDocument) =>
  Schema.encodeEffect(correctiveDocumentSchema)(document).pipe(
    Effect.flatMap(toJsonObject),
    Effect.catch(() => failCustomerInvoicesLoad("corrective-document.read"))
  );

export const CustomerInvoicesRpcHandlers = CustomerInvoicesRpcs.toLayer(
  CustomerInvoicesRpcs.of({
    "CustomerInvoices.list": () =>
      Effect.flatMap(CustomerInvoiceRecords, (records) => records.list).pipe(
        Effect.flatMap((invoices) => Effect.forEach(invoices, encodeInvoice)),
        Effect.provide(customerInvoiceRecords),
        Effect.mapError(answerRefusal)
      ),
    "CustomerInvoices.invoice": ({ invoiceId }) =>
      Effect.flatMap(CustomerInvoiceRecords, (records) =>
        records.find(invoiceId)
      ).pipe(
        Effect.flatMap(encodeInvoice),
        Effect.provide(customerInvoiceRecords),
        Effect.mapError(answerDocumentFailure)
      ),
    "CustomerInvoices.correctiveDocument": ({ invoiceId }) =>
      Effect.flatMap(CustomerInvoiceRecords, (records) =>
        records.correctiveDocument(invoiceId)
      ).pipe(
        Effect.flatMap(encodeCorrectiveDocument),
        Effect.provide(customerInvoiceRecords),
        Effect.mapError(answerDocumentFailure)
      ),
  })
);
