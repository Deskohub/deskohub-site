import {
  CustomerInvoiceNotFound,
  CustomerInvoicesLoadFailed,
  CustomerInvoicesRpcs,
  CustomerInvoicesUnavailable,
  correctiveDocumentFormatHeader,
  customerInvoiceRecordFormatHeader,
  extendedCustomerInvoiceRecordFormat,
  RequireCustomerInvoiceHost,
  refundedAtCorrectiveDocumentFormat,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Schema } from "effect";
import { answerFailure } from "../../shared/answer-unavailable";
import { onPreviewCustomerApi } from "../../shared/preview-external-providers";
import { AccountingSnapshotKeyService } from "../accounting/accounting-snapshot-key.service";
import {
  type CorrectiveDocument,
  correctiveDocumentSchema,
  legacyCorrectiveDocumentSchema,
  storedPartialCreditDocumentSchema,
  toLegacyCorrectiveDocument,
  toStoredPartialCreditDocument,
} from "../accounting/corrective-document-schema";
import type { Invoice } from "../accounting/invoice-record";
import {
  invoiceRecordSchema,
  legacyInvoiceRecordSchema,
  toLegacyInvoiceRecord,
} from "../accounting/invoice-record-schema";
import { paymentHostConfiguration } from "../checkout/checkout-payment-lookup";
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

type Tagged = { readonly _tag: string };

/** The customer's refusal, or a load failure already logged with its cause. */
const isAnswered = (error: Tagged) =>
  error instanceof CustomerInvoicesUnavailableError ||
  error instanceof CustomerInvoicesLoadError;

/**
 * The records' failures as their typed wire errors. Anything else, such as
 * records that couldn't be built, is a load failure of the account's
 * authority; nothing else crosses.
 */
const orRefusal = answerFailure((error: Tagged) => {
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
}, isAnswered);

/** A document's failures: the refusals, or another customer's or no invoice. */
const orDocumentRefusal = <A extends object, E extends Tagged, R>(
  document: Effect.Effect<A, E | CustomerInvoiceNotFoundError, R>
) =>
  document.pipe(
    Effect.catchIf(
      (error) => error instanceof CustomerInvoiceNotFoundError,
      () => Effect.undefined
    ),
    orRefusal,
    Effect.filterOrFail(
      (found) => found !== undefined,
      () => new CustomerInvoiceNotFound()
    )
  );

const toJsonObject = Schema.decodeUnknownEffect(Schema.JsonObject);

const acceptsExtendedFormat = (headers: Readonly<Record<string, string>>) =>
  headers[customerInvoiceRecordFormatHeader] ===
  extendedCustomerInvoiceRecordFormat;

const acceptsRefundedAtFormat = (headers: Readonly<Record<string, string>>) =>
  headers[correctiveDocumentFormatHeader] ===
  refundedAtCorrectiveDocumentFormat;

/** The stored JSON form a record travels in; an unencodable one fails to load. */
const encodeInvoice = (invoice: Invoice, extended: boolean) =>
  (extended
    ? Schema.encodeEffect(invoiceRecordSchema)(invoice)
    : Schema.encodeEffect(legacyInvoiceRecordSchema)(
        toLegacyInvoiceRecord(invoice)
      )
  ).pipe(
    Effect.flatMap(toJsonObject),
    Effect.catch((cause) => failCustomerInvoicesLoad("invoice.read", cause))
  );

type CorrectiveDocumentWireFormat = "legacy" | "extended" | "refunded-at";

const resolveCorrectiveDocumentFormat = (
  headers: Readonly<Record<string, string>>
): CorrectiveDocumentWireFormat => {
  if (acceptsRefundedAtFormat(headers)) {
    return "refunded-at";
  }
  if (acceptsExtendedFormat(headers)) {
    return "extended";
  }
  return "legacy";
};

const encodeCorrectiveDocumentByFormat = (
  document: CorrectiveDocument,
  format: CorrectiveDocumentWireFormat
) => {
  switch (format) {
    case "refunded-at":
      return Schema.encodeEffect(correctiveDocumentSchema)(document);
    case "extended":
      return Schema.encodeEffect(storedPartialCreditDocumentSchema)(
        toStoredPartialCreditDocument(document)
      );
    case "legacy":
      return Schema.encodeEffect(legacyCorrectiveDocumentSchema)(
        toLegacyCorrectiveDocument(document)
      );
  }
};

const encodeCorrectiveDocument = (
  document: CorrectiveDocument,
  format: CorrectiveDocumentWireFormat
) =>
  encodeCorrectiveDocumentByFormat(document, format).pipe(
    Effect.flatMap(toJsonObject),
    Effect.catch((cause) =>
      failCustomerInvoicesLoad("corrective-document.read", cause)
    )
  );

const customerInvoiceHost = Layer.succeed(RequireCustomerInvoiceHost, (call) =>
  paymentHostConfiguration.pipe(
    Effect.tap((configuration) =>
      configuration === undefined
        ? Effect.void
        : onPreviewCustomerApi(Effect.void)
    ),
    answerFailure(
      () => new CustomerInvoicesLoadFailed({ code: "account.authority" })
    ),
    Effect.flatMap((configuration) =>
      configuration === undefined
        ? call
        : call.pipe(Effect.provide(configuration))
    )
  )
);

export const CustomerInvoicesRpcHandlers = CustomerInvoicesRpcs.toLayer(
  CustomerInvoicesRpcs.of({
    "CustomerInvoices.list": (_payload, { headers }) => {
      const extended = acceptsExtendedFormat(headers);
      return Effect.flatMap(
        CustomerInvoiceRecords,
        (records) => records.list
      ).pipe(
        Effect.flatMap((invoices) =>
          Effect.forEach(invoices, (invoice) =>
            encodeInvoice(invoice, extended)
          )
        ),
        Effect.provide(customerInvoiceRecords),
        orRefusal
      );
    },
    "CustomerInvoices.invoice": ({ invoiceId }, { headers }) => {
      const extended = acceptsExtendedFormat(headers);
      return Effect.flatMap(CustomerInvoiceRecords, (records) =>
        records.find(invoiceId)
      ).pipe(
        Effect.flatMap((invoice) => encodeInvoice(invoice, extended)),
        Effect.provide(customerInvoiceRecords),
        orDocumentRefusal
      );
    },
    "CustomerInvoices.correctiveDocument": ({ invoiceId }, { headers }) => {
      const format = resolveCorrectiveDocumentFormat(headers);
      return Effect.flatMap(CustomerInvoiceRecords, (records) =>
        records.correctiveDocument(invoiceId)
      ).pipe(
        Effect.flatMap((document) =>
          encodeCorrectiveDocument(document, format)
        ),
        Effect.provide(customerInvoiceRecords),
        orDocumentRefusal
      );
    },
    "CustomerInvoices.partialCreditDocument": (
      { invoiceId, creditNoteId },
      { headers }
    ) => {
      const format: CorrectiveDocumentWireFormat = acceptsRefundedAtFormat(
        headers
      )
        ? "refunded-at"
        : "extended";
      return Effect.flatMap(CustomerInvoiceRecords, (records) =>
        records.partialCreditDocument(invoiceId, creditNoteId)
      ).pipe(
        Effect.flatMap((document) =>
          encodeCorrectiveDocument(document, format)
        ),
        Effect.provide(customerInvoiceRecords),
        orDocumentRefusal
      );
    },
  })
).pipe(Layer.merge(customerInvoiceHost));
