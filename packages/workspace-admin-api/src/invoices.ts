import { supportedLocales } from "@deskohub/i18n/locale-registry";
import { Schema } from "effect";
import { administrationSources } from "./administration-source";
import { administrationCalendarDate } from "./calendar-date";
import {
  AdministrationCorrectiveDocumentId,
  AdministrationDotyposCustomerId,
  AdministrationInvoiceId,
  AdministrationPassId,
  AdministrationWorkspaceReservationId,
} from "./identifiers";
import { AdministrationPassProduct } from "./passes";
import { nullableField } from "./response-fields";

const administrationInvoiceText = (maximumLength: number) =>
  Schema.Trim.check(Schema.isNonEmpty(), Schema.isMaxLength(maximumLength));

export const AdministrationInvoiceCustomerAddress = Schema.Struct({
  line1: administrationInvoiceText(180),
  line2: Schema.optional(administrationInvoiceText(180)),
  city: administrationInvoiceText(255),
  postalCode: administrationInvoiceText(20),
  country: Schema.Trim.check(Schema.isPattern(/^[A-Z]{2}$/)),
});
export type AdministrationInvoiceCustomerAddress =
  typeof AdministrationInvoiceCustomerAddress.Type;

const administrationInvoiceCustomerContact = {
  email: Schema.Trim.check(
    Schema.isNonEmpty(),
    Schema.isMaxLength(255),
    Schema.isPattern(/^[^\s@]+@[^\s@]+\.[^\s@]+$/)
  ),
  phone: Schema.optional(administrationInvoiceText(20)),
  address: AdministrationInvoiceCustomerAddress,
};

export const AdministrationInvoiceCustomerDetails = Schema.Union([
  Schema.Struct({
    ...administrationInvoiceCustomerContact,
    kind: Schema.Literal("person"),
    firstName: administrationInvoiceText(100),
    lastName: administrationInvoiceText(100),
  }),
  Schema.Struct({
    ...administrationInvoiceCustomerContact,
    kind: Schema.Literal("business"),
    companyName: administrationInvoiceText(180),
    companyId: administrationInvoiceText(255),
    vatId: Schema.optional(administrationInvoiceText(255)),
    firstName: Schema.optional(administrationInvoiceText(100)),
    lastName: Schema.optional(administrationInvoiceText(100)),
  }),
]);
export type AdministrationInvoiceCustomerDetails =
  typeof AdministrationInvoiceCustomerDetails.Type;

export const AdministrationInvoiceCustomerInput = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("existing"),
    customerId: AdministrationDotyposCustomerId,
    details: AdministrationInvoiceCustomerDetails,
  }),
  Schema.Struct({
    kind: Schema.Literal("new"),
    details: AdministrationInvoiceCustomerDetails,
  }),
]);
export type AdministrationInvoiceCustomerInput =
  typeof AdministrationInvoiceCustomerInput.Type;

export const AdministrationInvoiceCreateInput = Schema.Struct({
  /** Chosen by the caller, so a retried creation names the same invoice. */
  invoiceId: AdministrationInvoiceId.annotateKey({ changeKey: true }),
  customer: AdministrationInvoiceCustomerInput,
  locale: Schema.Literals(supportedLocales),
  serviceDate: administrationCalendarDate,
  payment: Schema.Union([
    Schema.Struct({
      status: Schema.Literal("due"),
      date: administrationCalendarDate,
    }),
    Schema.Struct({
      status: Schema.Literal("paid"),
      date: administrationCalendarDate,
    }),
  ]),
  currency: Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/)),
  variableSymbol: Schema.optional(
    Schema.Trim.check(Schema.isPattern(/^\d{1,10}$/))
  ),
  lines: Schema.Array(
    Schema.Struct({
      description: administrationInvoiceText(1000),
      price: Schema.Trim.check(Schema.isPattern(/^[+-]?\d+(?:\.\d+)?$/)),
    })
  ).check(Schema.isMinLength(1)),
});
export type AdministrationInvoiceCreateInput =
  typeof AdministrationInvoiceCreateInput.Type;

export const AdministrationInvoiceSort = Schema.Literals([
  "invoiceNumber",
  "issuedAt",
  "customer",
  "total",
  "paymentStatus",
  "source",
  "delivery",
]);
export type AdministrationInvoiceSort = typeof AdministrationInvoiceSort.Type;

export const AdministrationInvoiceDeliveryState = Schema.Literals([
  "missing",
  "processing",
  "accepted",
  "failed",
]);

/**
 * Part of an invoice number to search by, such as `WS-FV-2026-000042`,
 * `2026-42`, `2026000042` or `42`. Anything else is refused, so a name, an email address or
 * a phone number never goes into a page address as one.
 */
export const AdministrationInvoiceNumberSearch = Schema.Trim.check(
  Schema.isPattern(
    /^(?:[A-Za-z]{2}[-/]){0,2}(?:\d{1,6}(?:[-/]\d{0,6})?|20\d{5,8})$/
  )
);

/** How far an invoice's emails got, as the list shows and filters it. */
export const AdministrationInvoiceDeliveryProgress = Schema.Literals([
  "needs_attention",
  "sending",
  "sent",
]);
export type AdministrationInvoiceDeliveryProgress =
  typeof AdministrationInvoiceDeliveryProgress.Type;

/** How far the emails about an issued invoice got, per audience. */
export const AdministrationInvoiceDelivery = Schema.Struct({
  customer: AdministrationInvoiceDeliveryState,
  internal: AdministrationInvoiceDeliveryState,
});

/** One line of an issued invoice, its price already formatted. */
export const AdministrationInvoiceLine = Schema.Struct({
  description: Schema.String,
  price: Schema.String,
});

/** Whether an invoice still stands. */
export const AdministrationInvoiceState = Schema.Literals([
  "live",
  "cancelled",
]);

export const AdministrationInvoicePaymentStatus = Schema.Literals([
  "paid",
  "issued",
  "due",
  "overdue",
]);
export type AdministrationInvoicePaymentStatus =
  typeof AdministrationInvoicePaymentStatus.Type;

/** What narrows an invoice list; every filter given has to match. */
export const administrationInvoiceFilters = {
  number: Schema.optional(
    AdministrationInvoiceNumberSearch.annotate({
      description:
        "Part of an invoice number. Never pass a name or an email address; search customers first and pass customerId.",
    })
  ),
  customerId: Schema.optional(AdministrationDotyposCustomerId),
  reservationId: Schema.optional(AdministrationWorkspaceReservationId),
  /** The invoices that bill the purchase of this pass. */
  passId: Schema.optional(AdministrationPassId),
  payment: Schema.optional(AdministrationInvoicePaymentStatus),
  delivery: Schema.optional(AdministrationInvoiceDeliveryProgress),
};

/** A cancellation notice's state per audience; `not_owed` until one is claimed. */
const AdministrationInvoiceNoticeState = Schema.Literals([
  "not_owed",
  "processing",
  "accepted",
  "failed",
]);

export const AdministrationInvoiceNotices = Schema.Struct({
  customer: AdministrationInvoiceNoticeState,
  internal: AdministrationInvoiceNoticeState,
  needsAttention: Schema.Boolean,
});
export type AdministrationInvoiceNotices =
  typeof AdministrationInvoiceNotices.Type;

/**
 * Who cancelled an invoice, when, through which channel and why, and the
 * corrective document (credit note) that reverses it.
 */
export const AdministrationInvoiceCancellation = Schema.Struct({
  cancelledAt: Schema.String,
  cause: Schema.Literals(["invoice_cancellation", "reservation_cancellation"]),
  source: Schema.Literals(administrationSources),
  /**
   * The administrator's login email when they cancelled, or empty when
   * `initiatedBy` is `"customer_withdrawal"`.
   */
  actor: Schema.String,
  /**
   * Set when a customer withdrawal triggered the cancellation; keeps wire
   * compatibility with older clients that only know staff causes and sources.
   */
  initiatedBy: Schema.optionalKey(Schema.Literal("customer_withdrawal")),
  correctiveDocumentNumber: Schema.String,
  correctiveDocumentIssuedAt: Schema.String,
  /** Unprefixed; the proxy opens it in the operator's language. */
  correctiveDocumentPdfUrl: Schema.String,
  notices: AdministrationInvoiceNotices,
});
export type AdministrationInvoiceCancellation =
  typeof AdministrationInvoiceCancellation.Type;

/** One partial credit note reducing an issued invoice without cancelling it in full. */
export const AdministrationInvoicePartialCredit = Schema.Struct({
  id: AdministrationCorrectiveDocumentId,
  documentNumber: Schema.String,
  issuedAt: Schema.String,
  /** Exact positive decimal amount credited off the invoice. */
  creditedAmount: Schema.String,
  currency: Schema.String,
  cause: Schema.Literals(["customer_withdrawal", "partial_credit"]),
  source: Schema.Literals([...administrationSources, "customer-withdrawal"]),
  /** Administrator login email when staff-initiated; null for customer withdrawals. */
  actor: Schema.NullOr(Schema.String),
  /** Unprefixed; the proxy opens it in the operator's language. */
  pdfUrl: Schema.String,
  notices: AdministrationInvoiceNotices,
});
export type AdministrationInvoicePartialCredit =
  typeof AdministrationInvoicePartialCredit.Type;

/** What cancelling or partially crediting a live invoice would do; the server rechecks it. */
export const AdministrationInvoiceCancellationPlan = Schema.Struct({
  /** `owed`: the invoice was sent to the customer, who gets a cancellation notice. */
  customerNotice: Schema.Literals(["owed", "not_owed"]),
  /**
   * `cancels_reservation`: the invoice bills a live reservation, which is
   * cancelled with it; `cancellation_in_progress` refuses until that ends.
   */
  reservation: Schema.Literals([
    "none",
    "cancels_reservation",
    "already_cancelled",
    "cancellation_in_progress",
  ]),
  /** The active pass the invoice bills. Null otherwise, and from servers that predate it. */
  passStaysActive: nullableField(AdministrationPassProduct).annotate({
    description:
      "Warn before cancelling when set: the invoice bills this active pass, which stays active, and the pass can't be invoiced again automatically.",
  }),
  /** Sum of partial credits already issued against the invoice. */
  creditedAmount: Schema.optionalKey(Schema.String),
  /** Uncredited balance remaining on the invoice. */
  remainingAmount: Schema.optionalKey(Schema.String),
  /** True when the live invoice can receive a partial credit note. */
  partialCreditAllowed: Schema.optionalKey(Schema.Boolean),
  /** Pre-filled partial credit amount when a partial refund has not yet been credited. */
  suggestedCreditAmount: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type AdministrationInvoiceCancellationPlan =
  typeof AdministrationInvoiceCancellationPlan.Type;

/** Issues a partial credit note reducing a live invoice by `amount`. */
export const AdministrationInvoicePartialCreditInput = Schema.Struct({
  amount: Schema.Trim.check(Schema.isPattern(/^\d+(?:[.,]\d{1,2})?$/)),
  confirmedCustomerNotice: Schema.Boolean,
  /** Caller idempotency key so a retried credit issues once. */
  requestId: Schema.String.check(Schema.isUUID()).annotateKey({
    changeKey: true,
  }),
  /**
   * Optional Prague calendar date (YYYY-MM-DD) when the credit event happened
   * (e.g. a December credit recorded in January). Defaults to today; must not
   * be in the future or before the corrected invoice's issue date.
   */
  eventDate: Schema.optionalKey(administrationCalendarDate).annotateKey({
    description:
      "Optional Prague calendar date (YYYY-MM-DD) when the accounting event occurred. Defaults to today; must not be in the future or before the corrected invoice's issue date.",
  }),
});
export type AdministrationInvoicePartialCreditInput =
  typeof AdministrationInvoicePartialCreditInput.Type;

export const AdministrationInvoicePartialCreditResult = Schema.Struct({
  invoiceId: AdministrationInvoiceId,
  outcome: Schema.Literals(["credited", "already_credited"]),
  partialCredit: AdministrationInvoicePartialCredit,
});
export type AdministrationInvoicePartialCreditResult =
  typeof AdministrationInvoicePartialCreditResult.Type;

/** An issued invoice, as both contracts answer its creation. */
export const AdministrationCreatedInvoice = Schema.Struct({
  invoiceId: AdministrationInvoiceId,
  invoiceNumber: Schema.String,
  changed: Schema.Boolean,
  needsAttention: Schema.Boolean,
});

export const AdministrationInvoiceRetryResult = Schema.Struct({
  invoiceId: AdministrationInvoiceId,
  changed: Schema.Boolean,
  needsAttention: Schema.Boolean,
  /**
   * Set when the invoice is cancelled: its cancellation notices were retried
   * instead of the invoice email. Null when the invoice email was retried,
   * and from servers that predate cancellation.
   */
  notices: nullableField(AdministrationInvoiceNotices),
});
export type AdministrationInvoiceRetryResult =
  typeof AdministrationInvoiceRetryResult.Type;

/**
 * Cancels an invoice. `confirmedCustomerNotice` confirms the notice the plan
 * showed. An invoice billing a live reservation also needs `reservation`: the
 * choice a reservation cancellation takes, and both are cancelled together.
 */
export const AdministrationInvoiceCancellationInput = Schema.Struct({
  confirmedCustomerNotice: Schema.Boolean,
  reservation: Schema.optionalKey(
    Schema.Struct({
      sendCancellationEmail: Schema.Boolean,
      /**
       * The reservation's `factsVersion` the operator confirmed. Released
       * `dhw` binaries omit it, and the check is skipped.
       */
      confirmedFactsVersion: Schema.optionalKey(
        Schema.String.annotate({
          description:
            "Before cancelling an invoice whose cancellationPlan.reservation is cancels_reservation, read that reservation and show the operator its customer, product, time and paymentFacts: what was paid for the booking and is returned, which isn't the invoice's balance. Pass the factsVersion of that read here. The server changes nothing when any of them differs now; read the reservation again and ask the operator again. Always pass it when the reservation has one.",
        })
      ),
    })
  ),
  /**
   * Optional Prague calendar date (YYYY-MM-DD) when the cancellation event
   * happened (e.g. a December cancellation written up in January). Defaults to
   * today; must not be in the future or before the corrected invoice's issue
   * date.
   */
  eventDate: Schema.optionalKey(administrationCalendarDate).annotateKey({
    description:
      "Optional Prague calendar date (YYYY-MM-DD) when the accounting event occurred. Defaults to today; must not be in the future or before the corrected invoice's issue date.",
  }),
});
export type AdministrationInvoiceCancellationInput =
  typeof AdministrationInvoiceCancellationInput.Type;

/** What became of the reservation cancelled with its invoice. */
export const AdministrationInvoiceReservationCancellation = Schema.Struct({
  reservationId: AdministrationWorkspaceReservationId,
  outcome: Schema.Literals(["cancelled", "already_cancelled"]),
  email: Schema.Literals(["not_requested", "sent", "failed"]),
});

export const AdministrationInvoiceCancellationResult = Schema.Struct({
  invoiceId: AdministrationInvoiceId,
  outcome: Schema.Literals(["cancelled", "already_cancelled"]),
  cancellation: AdministrationInvoiceCancellation,
  /** Set when the invoice's reservation was cancelled with it. */
  reservation: nullableField(AdministrationInvoiceReservationCancellation),
});
export type AdministrationInvoiceCancellationResult =
  typeof AdministrationInvoiceCancellationResult.Type;

export const AdministrationInvoiceArchiveResult = Schema.Struct({
  invoiceId: AdministrationInvoiceId,
  archivedAt: Schema.String,
  /** False when the invoice was already archived. */
  changed: Schema.Boolean,
});
export type AdministrationInvoiceArchiveResult =
  typeof AdministrationInvoiceArchiveResult.Type;

/** The Prague calendar date the customer paid on; a future one is refused. */
export const AdministrationInvoicePaymentInput = Schema.Struct({
  paidOn: administrationCalendarDate,
});
export type AdministrationInvoicePaymentInput =
  typeof AdministrationInvoicePaymentInput.Type;

export const AdministrationInvoicePaymentResult = Schema.Struct({
  invoiceId: AdministrationInvoiceId,
  paidOn: administrationCalendarDate,
  /** False when the same payment was already recorded. */
  changed: Schema.Boolean,
});
export type AdministrationInvoicePaymentResult =
  typeof AdministrationInvoicePaymentResult.Type;

/** What a new invoice starts from: payable currencies, dates, and a symbol. */
export const AdministrationInvoiceCreationDefaults = Schema.Struct({
  /** The currencies a receiving account is configured for. */
  currencies: Schema.Array(
    Schema.Struct({
      code: AdministrationInvoiceCreateInput.fields.currency,
      exponent: Schema.Number,
      name: Schema.String,
    })
  ),
  defaultCurrency: AdministrationInvoiceCreateInput.fields.currency,
  /** Today in the Workspace's time zone. */
  defaultServiceDate: administrationCalendarDate,
  defaultDueDate: administrationCalendarDate,
  suggestedVariableSymbol: Schema.String,
});
export type AdministrationInvoiceCreationDefaults =
  typeof AdministrationInvoiceCreationDefaults.Type;
