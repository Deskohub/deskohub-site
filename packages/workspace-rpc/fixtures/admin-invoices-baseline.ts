// Invoice administration contract frozen on Effect RPC SchemaBinary.
import { Cause, Effect, Exit, Option, Schema } from "effect-rpc-baseline";
import { RpcMessage, RpcSerialization } from "effect-rpc-baseline/rpc";
import type { readBaseline } from "./baseline-reader";

const InvalidCaller = Schema.TaggedStruct("InvalidCallerHeaders", {});
const tagged = (tag: string) => Schema.TaggedStruct(tag, {});
const invoicesUnavailable = tagged("AdminInvoicesUnavailable");
const invoiceNotFound = tagged("AdminInvoiceNotFound");
const customerRejected = Schema.TaggedStruct("AdminInvoiceCustomerRejected", {
  reason: Schema.Literals([
    "billing-details-invalid",
    "currency-not-payable",
    "customer-deleted",
    "customer-email-ambiguous",
    "customer-id-invalid",
    "customer-id-missing",
    "invoice-id-reused",
  ]),
  message: Schema.String,
});
const creationInProgress = tagged("AdminInvoiceCreationInProgress");
const cancellationRejected = Schema.TaggedStruct(
  "AdminInvoiceCancellationRejected",
  {
    code: Schema.Literals([
      "not_found",
      "reservation_confirmation_required",
      "reservation_cancellation_in_progress",
      "confirmation_stale",
      "document_unavailable",
      "persistence_failed",
    ]),
    message: Schema.String,
  }
);
const reservationCancellationRejected = Schema.TaggedStruct(
  "AdminInvoiceReservationCancellationRejected",
  {
    code: Schema.Literals([
      "not_found",
      "not_cancellable",
      "cancellation_failed",
    ]),
    reason: Schema.Literals([
      "not_found",
      "delivery_in_progress",
      "confirmation_in_progress",
      "invalid_state",
      "cancelled_in_dotypos",
      "pending_payment",
      "changed",
      "reservation_unavailable",
      "details_unavailable",
      "claim_failed",
      "dotypos_failed",
      "record_failed",
      "invoice_unavailable",
      "confirmation_stale",
    ]),
    message: Schema.String,
  }
);
const archiveRejected = Schema.TaggedStruct("AdminInvoiceArchiveRejected", {
  code: Schema.Literals(["not_found", "not_cancelled"]),
  message: Schema.String,
});
const paymentRejected = Schema.TaggedStruct("AdminInvoicePaymentRejected", {
  code: Schema.Literals([
    "not_found",
    "cancelled",
    "already_paid",
    "payment_not_requested",
    "payment_date_in_future",
  ]),
  message: Schema.String,
});

const Mutation = <S extends Schema.Top>(result: S) =>
  Schema.Struct({ result, invalidated: Schema.Array(Schema.String) });
const Locale = Schema.Literals([
  "en-US",
  "cs-CZ",
  "de-DE",
  "uk-UA",
  "sk-SK",
  "vi-VN",
  "hi-IN",
]);
const Product = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("cowork"),
    tier: Schema.Literals([
      "basic",
      "plus",
      "profi",
      "open-space",
      "reserved-desk",
    ]),
  }),
  Schema.Struct({ kind: Schema.Literal("meeting-room") }),
  Schema.Struct({ kind: Schema.Literal("office") }),
  Schema.Struct({ kind: Schema.Literal("table") }),
]);

const CustomerAddress = Schema.Struct({
  line1: Schema.String,
  line2: Schema.optional(Schema.String),
  city: Schema.String,
  postalCode: Schema.String,
  country: Schema.String,
});
const customerContact = {
  email: Schema.String,
  phone: Schema.optional(Schema.String),
  address: CustomerAddress,
};
const CustomerDetails = Schema.Union([
  Schema.Struct({
    ...customerContact,
    kind: Schema.Literal("person"),
    firstName: Schema.String,
    lastName: Schema.String,
  }),
  Schema.Struct({
    ...customerContact,
    kind: Schema.Literal("business"),
    companyName: Schema.String,
    companyId: Schema.String,
    vatId: Schema.optional(Schema.String),
    firstName: Schema.optional(Schema.String),
    lastName: Schema.optional(Schema.String),
  }),
]);
const CreateInput = Schema.Struct({
  invoiceId: Schema.String,
  customer: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("existing"),
      customerId: Schema.String,
      details: CustomerDetails,
    }),
    Schema.Struct({ kind: Schema.Literal("new"), details: CustomerDetails }),
  ]),
  locale: Locale,
  serviceDate: Schema.String,
  payment: Schema.Union([
    Schema.Struct({ status: Schema.Literal("due"), date: Schema.String }),
    Schema.Struct({ status: Schema.Literal("paid"), date: Schema.String }),
  ]),
  currency: Schema.String,
  variableSymbol: Schema.optional(Schema.String),
  lines: Schema.Array(
    Schema.Struct({ description: Schema.String, price: Schema.String })
  ),
});
const InvoiceRequest = Schema.Struct({ invoiceId: Schema.String });

const DeliveryStatus = Schema.Literals([
  "missing",
  "processing",
  "accepted",
  "failed",
]);
const NoticeStatus = Schema.Literals([
  "not_owed",
  "processing",
  "accepted",
  "failed",
]);
const Notices = Schema.Struct({
  customer: NoticeStatus,
  internal: NoticeStatus,
  needsAttention: Schema.Boolean,
});
const Cancellation = Schema.Struct({
  cancelledAt: Schema.String,
  cause: Schema.Literals(["invoice_cancellation", "reservation_cancellation"]),
  source: Schema.Literals(["admin-ui", "dhw-cli", "assistant"]),
  actor: Schema.String,
  correctiveDocumentNumber: Schema.String,
  correctiveDocumentIssuedAt: Schema.String,
  correctiveDocumentPdfUrl: Schema.String,
  notices: Notices,
});
const PartialCredit = Schema.Struct({
  id: Schema.String,
  documentNumber: Schema.String,
  issuedAt: Schema.String,
  creditedAmount: Schema.String,
  currency: Schema.String,
  cause: Schema.Literals(["partial_credit", "customer_withdrawal"]),
  source: Schema.Literals([
    "admin-ui",
    "dhw-cli",
    "assistant",
    "customer-withdrawal",
  ]),
  actor: Schema.NullOr(Schema.String),
  pdfUrl: Schema.String,
  notices: Notices,
});
const PartialCreditPdfRequest = Schema.Struct({
  invoiceId: Schema.String,
  creditNoteId: Schema.String,
});
const CustomerNotice = Schema.Literals(["owed", "not_owed"]);
const CancellationPlan = Schema.Struct({
  customerNotice: CustomerNotice,
  reservation: Schema.Literals([
    "none",
    "cancels_reservation",
    "already_cancelled",
    "cancellation_in_progress",
  ]),
});
const ListItem = Schema.Struct({
  id: Schema.String,
  invoiceNumber: Schema.String,
  issuedAt: Schema.String,
  customerId: Schema.String,
  customerName: Schema.String,
  reservationId: Schema.NullOr(Schema.String),
  total: Schema.String,
  currency: Schema.String,
  paymentStatus: Schema.Literals(["paid", "issued", "due", "overdue"]),
  source: Schema.Literals([
    "pass-purchase",
    "reservation-request",
    "post-order-link",
    "admin-ui",
    "dhw-cli",
    "assistant",
    "legacy",
  ]),
  actor: Schema.NullOr(Schema.String),
  delivery: Schema.Struct({
    customer: DeliveryStatus,
    internal: DeliveryStatus,
  }),
  needsAttention: Schema.Boolean,
  cancellation: Schema.NullOr(Cancellation),
  archivedAt: Schema.NullOr(Schema.String),
  replacesInvoiceId: Schema.NullOr(Schema.String),
  replacedByInvoiceId: Schema.NullOr(Schema.String),
});
const TableItem = Schema.Struct({
  ...ListItem.fields,
  actorName: Schema.NullOr(Schema.String),
});
const UnreadableInvoice = Schema.Struct({
  documentUnavailable: Schema.Literal(true),
  id: Schema.String,
  invoiceNumber: Schema.String,
  issuedAt: Schema.String,
  cancelledAt: Schema.NullOr(Schema.String),
  archivedAt: Schema.NullOr(Schema.String),
  replacesInvoiceId: Schema.NullOr(Schema.String),
  replacedByInvoiceId: Schema.NullOr(Schema.String),
});
const BuyerAddress = Schema.Struct({
  line1: Schema.String,
  line2: Schema.optional(Schema.String),
  city: Schema.String,
  postalCode: Schema.String,
  country: Schema.String,
});
const Buyer = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("person"),
    legalName: Schema.String,
    address: BuyerAddress,
  }),
  Schema.Struct({
    kind: Schema.Literal("business"),
    legalName: Schema.String,
    companyId: Schema.String,
    vatId: Schema.optional(Schema.String),
    address: BuyerAddress,
  }),
]);
const Settlement = Schema.Union([
  Schema.TaggedStruct("Paid", {
    paidOn: Schema.NullOr(Schema.String),
    variableSymbol: Schema.NullOr(Schema.String),
  }),
  Schema.TaggedStruct("PaymentRequested", {
    dueDate: Schema.String,
    variableSymbol: Schema.String,
  }),
  Schema.TaggedStruct("NothingDue", {
    statedDueDate: Schema.NullOr(Schema.String),
  }),
]);
const Pdf = Schema.Struct({
  fileName: Schema.String,
  bytes: Schema.Uint8Array,
});
const pdfErrors = Schema.Union([invoiceNotFound, invoicesUnavailable]);
const creationErrors = Schema.Union([
  customerRejected,
  creationInProgress,
  invoicesUnavailable,
]);

const previewErrors = Schema.Union([customerRejected, invoicesUnavailable]);

const schemasFor = (tag: string) => {
  switch (tag) {
    case "AdminInvoices.getInvoiceBreadcrumb":
      return {
        request: InvoiceRequest,
        success: Schema.Struct({ invoiceNumber: Schema.NullOr(Schema.String) }),
        error: invoicesUnavailable,
      };
    case "AdminInvoices.listInvoices":
      return {
        request: Schema.Struct({
          sort: Schema.optional(
            Schema.Literals([
              "invoiceNumber",
              "issuedAt",
              "customer",
              "total",
              "paymentStatus",
              "source",
              "delivery",
            ])
          ),
          direction: Schema.optional(Schema.Literals(["asc", "desc"])),
          page: Schema.optional(Schema.Number),
        }),
        success: Schema.Struct({
          items: Schema.Array(Schema.Union([TableItem, UnreadableInvoice])),
          total: Schema.Number,
          page: Schema.Number,
          pageSize: Schema.Number,
          pageCount: Schema.Number,
        }),
        error: invoicesUnavailable,
      };
    case "AdminInvoices.getInvoice":
      return {
        request: InvoiceRequest,
        success: Schema.Struct({
          ...ListItem.fields,
          cancellationPlan: Schema.NullOr(CancellationPlan),
          locale: Locale,
          serviceDate: Schema.NullOr(Schema.String),
          dueDate: Schema.NullOr(Schema.String),
          paidOn: Schema.NullOr(Schema.String),
          variableSymbol: Schema.NullOr(Schema.String),
          lines: Schema.Array(
            Schema.Struct({ description: Schema.String, price: Schema.String })
          ),
          buyer: Buyer,
          pdfUrl: Schema.String,
          settlement: Settlement,
        }),
        error: pdfErrors,
      };
    case "AdminInvoices.getInvoicePdf":
    case "AdminInvoices.getInvoiceCorrectiveDocumentPdf":
      return { request: InvoiceRequest, success: Pdf, error: pdfErrors };
    case "AdminInvoices.getInvoicePartialCreditPdf":
      return {
        request: PartialCreditPdfRequest,
        success: Pdf,
        error: pdfErrors,
      };
    case "AdminInvoices.getInvoicePreviewPdf":
      return {
        request: Schema.Struct({ previewId: Schema.String }),
        success: Pdf,
        error: pdfErrors,
      };
    case "AdminInvoices.getInvoiceCreationDefaults":
      return {
        request: Schema.Void,
        success: Schema.Struct({
          currencies: Schema.Array(
            Schema.Struct({
              code: Schema.String,
              exponent: Schema.Number,
              name: Schema.String,
            })
          ),
          defaultCurrency: Schema.String,
          defaultServiceDate: Schema.String,
          defaultDueDate: Schema.String,
          suggestedVariableSymbol: Schema.String,
        }),
        error: invoicesUnavailable,
      };
    case "AdminInvoices.previewInvoice":
      return {
        request: CreateInput,
        success: Schema.Uint8Array,
        error: previewErrors,
      };
    case "AdminInvoices.createInvoice":
      return {
        request: CreateInput,
        success: Mutation(
          Schema.Struct({
            invoiceId: Schema.String,
            invoiceNumber: Schema.String,
            changed: Schema.Boolean,
            needsAttention: Schema.Boolean,
          })
        ),
        error: creationErrors,
      };
    case "AdminInvoices.searchInvoiceCustomers":
      return {
        request: Schema.Struct({ query: Schema.String }),
        success: Schema.Array(
          Schema.Struct({
            id: Schema.String,
            displayName: Schema.String,
            hasName: Schema.Boolean,
            lifecycle: Schema.Literals(["active", "expired", "deleted"]),
            email: Schema.NullOr(Schema.String),
            details: CustomerDetails,
          })
        ),
        error: invoicesUnavailable,
      };
    case "AdminInvoices.resendInvoice":
      return {
        request: InvoiceRequest,
        success: Mutation(
          Schema.Struct({
            invoiceId: Schema.String,
            changed: Schema.Boolean,
            needsAttention: Schema.Boolean,
            notices: Schema.NullOr(Notices),
            reservationId: Schema.NullOr(Schema.String),
          })
        ),
        error: pdfErrors,
      };
    case "AdminInvoices.previewInvoiceCancellation":
      return {
        request: InvoiceRequest,
        success: Schema.Union([
          Schema.Struct({ state: Schema.Literal("cancelled") }),
          Schema.Struct({
            state: Schema.Literal("live"),
            invoiceNumber: Schema.String,
            customerNotice: CustomerNotice,
            reservation: Schema.NullOr(
              Schema.Struct({
                reservationId: Schema.String,
                type: Schema.Literals([
                  "cowork",
                  "meeting-room",
                  "office",
                  "table",
                ]),
                product: Product,
                date: Schema.NullOr(Schema.String),
                startsAt: Schema.NullOr(Schema.String),
                endsAt: Schema.NullOr(Schema.String),
              })
            ),
          }),
        ]),
        error: Schema.Union([
          invoiceNotFound,
          cancellationRejected,
          invoicesUnavailable,
        ]),
      };
    case "AdminInvoices.cancelInvoice":
      return {
        request: Schema.Struct({
          invoiceId: Schema.String,
          confirmedCustomerNotice: Schema.Boolean,
          reservation: Schema.optionalKey(
            Schema.Struct({ sendCancellationEmail: Schema.Boolean })
          ),
        }),
        success: Mutation(
          Schema.Struct({
            invoiceId: Schema.String,
            outcome: Schema.Literals(["cancelled", "already_cancelled"]),
            cancellation: Cancellation,
            reservation: Schema.NullOr(
              Schema.Struct({
                reservationId: Schema.String,
                outcome: Schema.Literals(["cancelled", "already_cancelled"]),
                email: Schema.Literals(["not_requested", "sent", "failed"]),
              })
            ),
          })
        ),
        error: Schema.Union([
          invoiceNotFound,
          cancellationRejected,
          reservationCancellationRejected,
          invoicesUnavailable,
        ]),
      };
    case "AdminInvoices.creditInvoice":
      return {
        request: Schema.Struct({
          invoiceId: Schema.String,
          amount: Schema.String,
          confirmedCustomerNotice: Schema.Boolean,
          requestId: Schema.optionalKey(Schema.String),
        }),
        success: Mutation(
          Schema.Struct({
            invoiceId: Schema.String,
            outcome: Schema.Literals(["credited", "already_credited"]),
            partialCredit: PartialCredit,
          })
        ),
        error: Schema.Union([
          invoiceNotFound,
          cancellationRejected,
          invoicesUnavailable,
        ]),
      };
    case "AdminInvoices.archiveInvoice":
      return {
        request: InvoiceRequest,
        success: Mutation(
          Schema.Struct({
            invoiceId: Schema.String,
            archivedAt: Schema.String,
            changed: Schema.Boolean,
          })
        ),
        error: Schema.Union([
          invoiceNotFound,
          archiveRejected,
          invoicesUnavailable,
        ]),
      };
    case "AdminInvoices.markInvoicePaid":
      return {
        request: Schema.Struct({
          invoiceId: Schema.String,
          paidOn: Schema.String,
        }),
        success: Mutation(
          Schema.Struct({
            invoiceId: Schema.String,
            paidOn: Schema.String,
            changed: Schema.Boolean,
          })
        ),
        error: Schema.Union([
          invoiceNotFound,
          paymentRejected,
          invoicesUnavailable,
        ]),
      };
    default:
      throw new Error(`Unknown invoice administration RPC: ${tag}`);
  }
};

export const readAdminInvoicesBaseline = Effect.runSync(
  Effect.gen(function* () {
    const { codecFor, makeUnsafe } = yield* RpcSerialization.RpcSerialization;
    const decode = <
      S extends Schema.Top & { readonly DecodingServices: never },
    >(
      schema: S
    ) => Schema.decodeUnknownSync(codecFor(schema));

    return (
      tag: string,
      kind: Parameters<typeof readBaseline>[1],
      bytes: Uint8Array
    ): unknown => {
      const schemas = schemasFor(tag);

      switch (kind) {
        case "request-payload":
          return decode(schemas.request)(bytes);
        case "success":
          return decode(schemas.success)(bytes);
        case "rejected":
          return { _tag: decode(schemas.error)(bytes)._tag };
        case "invalid-caller":
          return decode(InvalidCaller)(bytes);
        case "request-frame":
        case "exit-frame": {
          const parser = makeUnsafe();
          const midpoint = Math.floor(bytes.length / 2);
          const frames = [
            ...parser.decode(bytes.subarray(0, midpoint)),
            ...parser.decode(bytes.subarray(midpoint)),
          ];
          if (frames.length !== 1)
            throw new Error("Expected one baseline frame");
          const message = Schema.decodeUnknownSync(RpcMessage.EncodedSchema)(
            frames[0]
          );
          if (message._tag === "Request") {
            return {
              ...message,
              payload: decode(schemas.request)(message.payload),
            };
          }
          if (message._tag !== "Exit")
            throw new Error("Expected a baseline exit");
          const failure = Schema.Union([schemas.error, InvalidCaller]);
          const exit = decode(
            Schema.Exit(schemas.success, failure, Schema.Defect())
          )(message.exit);
          return {
            _tag: message._tag,
            requestId: message.requestId,
            exit: Exit.isSuccess(exit)
              ? { _tag: "Success", value: exit.value }
              : {
                  _tag: "Failure",
                  error: Option.getOrThrow(Cause.findErrorOption(exit.cause))
                    ._tag,
                },
          };
        }
      }
    };
  }).pipe(Effect.provide(RpcSerialization.layerSchemaBinary()))
);
