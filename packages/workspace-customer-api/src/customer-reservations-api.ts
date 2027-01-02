import { Schema } from "effect";
import {
  HttpApi,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
  OpenApi,
} from "effect/http-api";
import {
  CustomerAccountLinkRequired,
  CustomerFeatureUnavailable,
  Money,
} from "./customer-account-api";
import {
  CustomerCheckout,
  CustomerCheckoutReturnTarget,
  HoldRemainingSeconds,
} from "./customer-booking-checkout-api";
import {
  CustomerCoworkStay,
  CustomerReservationSelection,
} from "./customer-booking-selection";
import { CustomerLocale } from "./customer-locale";
import { customerInputParseOptions } from "./customer-profile";
import { CustomerServiceUnavailable } from "./customer-session";
import { CustomerTeamTableProduct } from "./customer-team-table-selection";
import { responseHeaders } from "./openapi-response-headers";

// Errors

/**
 * No order with this ID that the signed-in account may see: it doesn't
 * exist, or it belongs to someone else.
 */
export class CustomerReservationNotFound extends Schema.TaggedError<CustomerReservationNotFound>()(
  "CustomerReservationNotFound",
  {}
) {
  static schema = this.pipe(HttpApiSchema.status("NotFound"));
}

const isoInstant = Schema.String.annotate({
  description: "ISO 8601 instant.",
});

/**
 * The order has no door code to show: it isn't paid and confirmed yet, or it
 * has ended, and asking again can succeed only once its status changes. With
 * `shownFrom` it is confirmed, and its code shows from then: midnight in
 * Prague on the day its access starts.
 */
export class CustomerAccessCodeUnavailable extends Schema.TaggedError<CustomerAccessCodeUnavailable>()(
  "CustomerAccessCodeUnavailable",
  { shownFrom: Schema.optionalKey(isoInstant) }
) {
  static schema = this.pipe(HttpApiSchema.status("Conflict"));
}

/**
 * The order has no issued invoice: it isn't paid and confirmed yet, or it
 * needs none. Asking again can succeed only once its status changes.
 */
export class CustomerInvoiceNotIssued extends Schema.TaggedError<CustomerInvoiceNotIssued>()(
  "CustomerInvoiceNotIssued",
  {}
) {
  static schema = this.pipe(HttpApiSchema.status("Conflict"));
}

/**
 * Why the order has no payment page to open again: it is `paid`, a
 * `late_payment` of it is being checked, its hold was `released`, it has
 * `no_active_attempt` whose page is still open (it ended or never opened
 * one), or the page's `window_elapsed`. The order's status shows what to do
 * next.
 */
export const CustomerPaymentPageClosedReason = Schema.Literals([
  "paid",
  "late_payment",
  "released",
  "no_active_attempt",
  "window_elapsed",
]).annotate({ identifier: "CustomerPaymentPageClosedReason" });
export type CustomerPaymentPageClosedReason =
  typeof CustomerPaymentPageClosedReason.Type;

/**
 * The order's payment page can't be opened again, for `reason`. Asking again
 * can succeed only once a new payment opens a page.
 */
export class CustomerPaymentPageClosed extends Schema.TaggedError<CustomerPaymentPageClosed>()(
  "CustomerPaymentPageClosed",
  { reason: CustomerPaymentPageClosedReason }
) {
  static schema = this.pipe(HttpApiSchema.status("Conflict"));
}

/**
 * Why the order's payment can't be tried again in place. The order is
 * `paid`; its `payment_in_progress` may still complete; a `late_payment` of
 * it is being checked; another booking `superseded` it; its reservation was
 * cancelled (`reservation_cancelled`) or has ended (`reservation_ended`);
 * its details can't be rebuilt, or its reservation was released after a
 * payment left unfinished at the bank, whose late money is only refunded
 * (`details_unavailable`); its details need a person to look at them
 * (`needs_review`); the reserved spot was taken meanwhile
 * (`spot_unavailable`); or the provider shows the earlier payment may still
 * settle (`payment_settling`: check the order's status again later, don't
 * book again). For every reason but `payment_settling`, booking the same
 * selection again is the way on.
 */
export const CustomerPaymentRetryRefusedReason = Schema.Literals([
  "paid",
  "payment_in_progress",
  "late_payment",
  "superseded",
  "reservation_cancelled",
  "reservation_ended",
  "details_unavailable",
  "needs_review",
  "spot_unavailable",
  "payment_settling",
]).annotate({ identifier: "CustomerPaymentRetryRefusedReason" });
export type CustomerPaymentRetryRefusedReason =
  typeof CustomerPaymentRetryRefusedReason.Type;

/** The order's payment can't be tried again in place, for `reason`. */
export class CustomerPaymentRetryRefused extends Schema.TaggedError<CustomerPaymentRetryRefused>()(
  "CustomerPaymentRetryRefused",
  { reason: CustomerPaymentRetryRefusedReason }
) {
  static schema = this.pipe(HttpApiSchema.status("Conflict"));
}

/**
 * The invitation can't be sent again now: `cooldown` while the last one is
 * recent (try again at `retryAt`), `not-confirmed` while the order isn't
 * paid and confirmed, or after it was cancelled.
 */
export const CustomerInvitationResendRefusedReason = Schema.Literals([
  "cooldown",
  "not-confirmed",
]).annotate({ identifier: "CustomerInvitationResendRefusedReason" });
export type CustomerInvitationResendRefusedReason =
  typeof CustomerInvitationResendRefusedReason.Type;

export class CustomerInvitationResendRefused extends Schema.TaggedError<CustomerInvitationResendRefused>()(
  "CustomerInvitationResendRefused",
  {
    reason: CustomerInvitationResendRefusedReason,
    retryAt: Schema.optional(
      Schema.String.annotate({ description: "ISO 8601 instant." })
    ),
  }
) {
  static schema = this.pipe(HttpApiSchema.status("Conflict"));
}

// Reservations

/** An order the website booked: the ID its status and door code go by. */
export const CustomerReservationOrderId = Schema.NonEmptyString.pipe(
  Schema.brand("WorkspaceReservationId")
).annotate({
  identifier: "CustomerReservationOrderId",
  description: "Opaque identifier of an order booked on the website.",
});
export type CustomerReservationOrderId = typeof CustomerReservationOrderId.Type;

/** The kinds of space an order books. */
export const CustomerReservationKind = Schema.Literals([
  "cowork",
  "meeting-room",
  "office",
]).annotate({ identifier: "CustomerReservationKind" });
export type CustomerReservationKind = typeof CustomerReservationKind.Type;

/** The cowork tiers a reservation can have, current and historical. */
export const CustomerCoworkTier = Schema.Literals([
  "basic",
  "plus",
  "profi",
  "open-space",
  "reserved-desk",
]).annotate({ identifier: "CustomerCoworkTier" });
export type CustomerCoworkTier = typeof CustomerCoworkTier.Type;

/** What a reservation in the history books; `other` for any other product. */
export const CustomerReservationProduct = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("cowork"),
    tier: CustomerCoworkTier,
    /**
     * The stay its booked time shows: overnight for an Open Space or Reserved
     * Desk seat held from noon to noon the next date. Absent when its time
     * can't be read; read an absent stay as a day.
     */
    stay: Schema.optionalKey(CustomerCoworkStay),
  }),
  Schema.Struct({ kind: Schema.Literal("meeting-room") }),
  Schema.Struct({ kind: Schema.Literal("office") }),
  Schema.Struct({
    kind: Schema.Literal("other"),
    /** Team Table uses the legacy fallback tag so older clients can read it. */
    family: Schema.optionalKey(Schema.Literal("table")),
    /** Absent when the booked size or interval cannot be reconstructed. */
    teamTable: Schema.optionalKey(CustomerTeamTableProduct),
  }),
]).annotate({ identifier: "CustomerReservationProduct" });
export type CustomerReservationProduct = typeof CustomerReservationProduct.Type;

/**
 * The other party of a reservation in the history: the customer the account
 * booked it for, or the account that booked it for the account's own
 * customer. A name that couldn't be read is null; a deleted author is never
 * named.
 */
export const CustomerReservationParty = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("booked-for"),
    customerName: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("booked-by"),
    authorName: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({ kind: Schema.Literal("booked-by-deleted-account") }),
]).annotate({ identifier: "CustomerReservationParty" });
export type CustomerReservationParty = typeof CustomerReservationParty.Type;

export const CustomerReservationStatus = Schema.Literals([
  "cancelled",
  "confirmed",
  "pending",
  "requires-attention",
]).annotate({ identifier: "CustomerReservationStatus" });
export type CustomerReservationStatus = typeof CustomerReservationStatus.Type;

/**
 * The door code of a paid, confirmed order, and when the lock accepts it.
 */
export const CustomerReservationAccess = Schema.Struct({
  code: Schema.NonEmptyString,
  accessStartsAt: isoInstant,
  accessEndsAt: isoInstant,
  /** The assigned Team Table, when its name is available. */
  tableName: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "CustomerReservationAccess" });
export type CustomerReservationAccess = typeof CustomerReservationAccess.Type;

/**
 * What booking a reservation again sends to `createCheckout`: its selection,
 * and `earlySetup` beside it for a meeting room booked with early setup.
 */
export const CustomerBookedSelection = Schema.Struct({
  selection: CustomerReservationSelection,
  earlySetup: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "CustomerBookedSelection" });
export type CustomerBookedSelection = typeof CustomerBookedSelection.Type;

/** A reservation as the account page's history lists it. */
/** Whether the customer can withdraw from an order now, and until when. */
export const CustomerReservationWithdrawalAvailability = Schema.Struct({
  eligible: Schema.Boolean,
  periodEndsAt: isoInstant,
}).annotate({ identifier: "CustomerReservationWithdrawalAvailability" });

/**
 * The settlements the server produces, the current coverage of a visit's
 * price, apart from the reservation's and its payment's status. `paid`: the
 * customer paid money and keeps some of it paid after refunds made or owed;
 * `free`: settled at no charge, such as a fully discounted order;
 * `entry-pack`: an Entry pack entry paid the visit, even when money paid for
 * add-ons.
 */
const customerReservationSettlements = ["paid", "free", "entry-pack"] as const;
export type CustomerReservationSettlement =
  (typeof customerReservationSettlements)[number];

/**
 * A settlement on the wire: an open string, so a later server can add a
 * value without breaking shipped builds. Clients match the values they know
 * and treat any other as absent.
 */
const CustomerReservationSettlementValue = Schema.String.annotate({
  identifier: "CustomerReservationSettlement",
  description: `Known values: ${customerReservationSettlements.join(", ")}. Clients ignore any other value.`,
  examples: [...customerReservationSettlements],
});

export const CustomerReservationSummary = Schema.Struct({
  /** Unique within the history; only for telling entries apart. */
  id: Schema.String,
  /** Absent for a reservation not booked on the website. */
  orderId: Schema.optional(CustomerReservationOrderId),
  /**
   * Marks a review account's sample or simulated hold: it has a status but
   * never a door code.
   */
  reviewSandbox: Schema.optional(Schema.Literal(true)),
  /** Absent when the account's own customer booked it for itself. */
  party: Schema.optional(CustomerReservationParty),
  product: CustomerReservationProduct,
  /** Null when the provider's time can't be read. */
  startsAt: Schema.NullOr(isoInstant),
  endsAt: Schema.NullOr(isoInstant),
  /**
   * When the customer of a meeting room booked with early setup may arrive,
   * before `startsAt`.
   */
  setupStartsAt: Schema.optional(isoInstant),
  /** Null when the provider's seat count can't be read. */
  seats: Schema.NullOr(Schema.Int),
  status: CustomerReservationStatus,
  /**
   * The current coverage of the visit's price (`customerReservationSettlements`),
   * apart from `status` and the order's payment status. Absent when none
   * applies: a reservation not booked on the website, an unpaid or fully
   * refunded order, an Unlimited pass day, or an Entry pack claim released
   * without being used.
   */
  settlement: Schema.optionalKey(CustomerReservationSettlementValue),
  /**
   * The catalog name of `product` in the request's locale, as the website
   * names it.
   */
  productName: Schema.optional(Schema.String),
  /**
   * When the order's door code works: the span the reservation system holds,
   * early setup included. Absent for a reservation not booked on the website
   * or whose time can't be read.
   */
  accessStartsAt: Schema.optional(isoInstant),
  accessEndsAt: Schema.optional(isoInstant),
  /**
   * What booking it again sends, so a client can preselect it. Absent when
   * its product can no longer be booked, such as a retired cowork tier.
   */
  bookedSelection: Schema.optional(CustomerBookedSelection),
  /**
   * The door code of a confirmed booking whose access starts by today in
   * Prague and hasn't ended. Absent otherwise, for a review account, or
   * while the code can't be shown now: the order's access endpoint then
   * answers why.
   */
  todayAccess: Schema.optional(CustomerReservationAccess),
  /**
   * The online withdrawal entry point of a paid, confirmed order the account
   * booked, while the withdrawal function is released: whether the customer
   * can withdraw now, and when the withdrawal period ends (exclusive).
   */
  withdrawal: Schema.optional(CustomerReservationWithdrawalAvailability),
}).annotate({ identifier: "CustomerReservationSummary" });
export type CustomerReservationSummary = typeof CustomerReservationSummary.Type;

/**
 * The signed-in account's reservations, grouped as the account page groups
 * them: current until their end, past once ended or cancelled, and
 * `unavailable` when their time can't be read.
 */
export const CustomerReservationHistory = Schema.Struct({
  current: Schema.Array(CustomerReservationSummary),
  past: Schema.Array(CustomerReservationSummary),
  unavailable: Schema.Array(CustomerReservationSummary),
}).annotate({ identifier: "CustomerReservationHistory" });
export type CustomerReservationHistory = typeof CustomerReservationHistory.Type;

/**
 * Where an order is between checkout and the booked reservation. `created`:
 * held, not paid yet; `pending`: payment in progress; `paid_*`: paid and
 * being confirmed; `fulfilled`: confirmed; `payment_failed`, `cancelled`,
 * `expired`: not booked; `late_payment_*`: a payment that arrived after the
 * hold expired or was replaced is being checked or will be refunded.
 * `*_delayed` asks the customer to wait longer than usual.
 */
export const CustomerOrderStatus = Schema.Literals([
  "created",
  "pending",
  "payment_pending_delayed",
  "paid_waiting_fulfillment",
  "paid_fulfillment_delayed",
  "paid_awaiting_delivery",
  "paid_delivery_delayed",
  "fulfilled",
  "fulfillment_failed",
  "payment_failed",
  "cancelled",
  "expired",
  "late_payment_checking",
  "late_payment_refund",
  "late_payment_review",
]).annotate({ identifier: "CustomerOrderStatus" });
export type CustomerOrderStatus = typeof CustomerOrderStatus.Type;

export const CustomerOrderPaymentStatus = Schema.Literals([
  "not_started",
  "pending",
  "paid",
  "failed",
  "cancelled",
  "expired",
]).annotate({ identifier: "CustomerOrderPaymentStatus" });
export type CustomerOrderPaymentStatus = typeof CustomerOrderPaymentStatus.Type;

export const CustomerOrderFulfillmentStatus = Schema.Literals([
  "not_started",
  "processing",
  "awaiting_delivery",
  "fulfilled",
  "failed",
]).annotate({ identifier: "CustomerOrderFulfillmentStatus" });
export type CustomerOrderFulfillmentStatus =
  typeof CustomerOrderFulfillmentStatus.Type;

/**
 * An order's status as its status page shows it, after the page's refresh
 * with the payment provider. The time and total are absent while the order
 * doesn't have them.
 */
/** A person the booker invited to an order by email address. */
export const CustomerReservationInviteeId = Schema.NonEmptyString.pipe(
  Schema.brand("ReservationInviteeId")
).annotate({
  identifier: "CustomerReservationInviteeId",
  description: "Opaque identifier of a person invited to an order.",
});
export type CustomerReservationInviteeId =
  typeof CustomerReservationInviteeId.Type;

/** An invited person as the order's booker sees them. */
export const CustomerReservationInvitee = Schema.Struct({
  id: CustomerReservationInviteeId,
  email: Schema.String,
  /** When their latest invitation was sent; null before it was sent. */
  invitationSentAt: Schema.NullOr(isoInstant),
  /**
   * When `resendInvitation` accepts this person again. Absent while it
   * accepts them now, or never will, such as for a cancelled order.
   */
  resendAvailableAt: Schema.optional(isoInstant),
}).annotate({ identifier: "CustomerReservationInvitee" });
export type CustomerReservationInvitee = typeof CustomerReservationInvitee.Type;

/**
 * Who is coming to a private office order: its customer (the contact) while
 * `contactAttends`, and the invited people in the order they were added.
 */
export const CustomerReservationPeople = Schema.Struct({
  contactAttends: Schema.Boolean,
  /** The paid, confirmed order currently accepts explicit invitation resends. */
  resendable: Schema.optionalKey(Schema.Boolean),
  invitees: Schema.Array(CustomerReservationInvitee),
}).annotate({ identifier: "CustomerReservationPeople" });
export type CustomerReservationPeople = typeof CustomerReservationPeople.Type;

export const CustomerOrderState = Schema.Struct({
  orderId: CustomerReservationOrderId,
  kind: CustomerReservationKind,
  status: CustomerOrderStatus,
  paymentStatus: CustomerOrderPaymentStatus,
  fulfillmentStatus: CustomerOrderFulfillmentStatus,
  /** With status `cancelled`, marks a cancelled reservation irrespective of the payment outcome. */
  reservationCancelled: Schema.optional(Schema.Literal(true)),
  /** Marks a review account's sample or simulated hold. */
  reviewSandbox: Schema.optional(Schema.Literal(true)),
  /**
   * When an order whose payment was never started (`created`) stops being
   * held. Until then its checkout can still be paid; after it the order ends
   * on its own and costs nothing.
   */
  holdExpiresAt: Schema.optional(isoInstant),
  holdRemainingSeconds: Schema.optional(HoldRemainingSeconds),
  /**
   * Marks a pending order whose payment page can be opened again
   * (`reopenPaymentPage`): the payment provider's order still shows no
   * activity, or, when it can't be asked, the page is inside its provisional
   * reopening window. The answer can change at any moment; reopening checks
   * again.
   */
  paymentPageReopenable: Schema.optional(Schema.Literal(true)),
  /**
   * Marks an unpaid order that can never be paid again (`retryPayment`
   * refuses it), so only booking again is left. Without
   * `paymentUnfinishedAtBankStep` the order could also be paid by QR, and a
   * bank transfer sent for it may still arrive: then its reservation is
   * confirmed if the place is still free, or the money is refunded.
   */
  paymentRetryUnavailable: Schema.optional(Schema.Literal(true)),
  /**
   * Marks an unpaid order released while its payment was unfinished at the
   * bank step. Money that still arrives on it is refunded.
   */
  paymentUnfinishedAtBankStep: Schema.optional(Schema.Literal(true)),
  startsAt: Schema.optional(isoInstant),
  endsAt: Schema.optional(isoInstant),
  /**
   * When the customer of a meeting room booked with early setup may arrive,
   * before `startsAt`.
   */
  setupStartsAt: Schema.optional(isoInstant),
  total: Schema.optional(Money),
  /**
   * What booking the order again sends, while its time and total are known
   * and its product can still be booked.
   */
  bookedSelection: Schema.optional(CustomerBookedSelection),
  /**
   * The customer withdrew from the order (§1830a): when, and what it owes
   * back. The reservation is cancelled; the refund follows within 14 days.
   */
  withdrawal: Schema.optional(
    Schema.Struct({ submittedAt: isoInstant, refundAmount: Money })
  ),
  /**
   * Who is coming, for an office order whose people were listed when it was
   * booked. Only the order's booker and customer see it; it is absent for
   * other orders.
   */
  people: Schema.optional(CustomerReservationPeople),
}).annotate({ identifier: "CustomerOrderState" });
export type CustomerOrderState = typeof CustomerOrderState.Type;

/**
 * An order's issued invoice as a PDF document, served as an attachment
 * named by the invoice number.
 */
export const CustomerInvoicePdf = Schema.Uint8Array.pipe(
  HttpApiSchema.asUint8Array({ contentType: "application/pdf" })
).annotate({
  identifier: "CustomerInvoicePdf",
  description: "The issued invoice as a PDF document.",
});

/**
 * A private site path for the signed-in customer to manage a reservation
 * invoice. The path carries a reservation capability and must not be cached,
 * logged, or shared.
 */
export const CustomerReservationInvoiceLink = Schema.Struct({
  path: Schema.String,
  locale: CustomerLocale,
}).annotate({ identifier: "CustomerReservationInvoiceLink" });
export type CustomerReservationInvoiceLink =
  typeof CustomerReservationInvoiceLink.Type;

/** Where the booked space is: its address, position, and map links. */
export const CustomerEstablishment = Schema.Struct({
  name: Schema.String,
  /** The whole address on one line. */
  formattedAddress: Schema.String,
  address: Schema.Struct({
    street: Schema.String,
    cityDistrict: Schema.String,
    city: Schema.String,
    postalCode: Schema.String,
    /** ISO 3166-1 alpha-2 country code. */
    country: Schema.String,
  }),
  coordinates: Schema.Struct({ lat: Schema.Number, lng: Schema.Number }),
  /** Google Maps directions to the space. */
  directionsUrl: Schema.String,
  /** Google Maps centred on the space. */
  mapUrl: Schema.String,
}).annotate({ identifier: "CustomerEstablishment" });
export type CustomerEstablishment = typeof CustomerEstablishment.Type;

// Endpoints

const OrderParams = { orderId: CustomerReservationOrderId } as const;

/**
 * Why the customer can't withdraw from the order now: it isn't paid and
 * confirmed (`not_withdrawable`), it was booked for a business
 * (`business_purpose`), the withdrawal period ended (`period_ended`), all of
 * its service has started (`performance_started`), or the customer already
 * withdrew (`already_withdrawn`). The customer may still contact the business.
 */
export const CustomerWithdrawalRefusedReason = Schema.Literals([
  "not_withdrawable",
  "business_purpose",
  "period_ended",
  "performance_started",
  "already_withdrawn",
]).annotate({ identifier: "CustomerWithdrawalRefusedReason" });
export type CustomerWithdrawalRefusedReason =
  typeof CustomerWithdrawalRefusedReason.Type;

/** The customer can't withdraw from the order, for `reason`. */
export class CustomerWithdrawalRefused extends Schema.TaggedError<CustomerWithdrawalRefused>()(
  "CustomerWithdrawalRefused",
  { reason: CustomerWithdrawalRefusedReason }
) {
  static schema = this.pipe(HttpApiSchema.status("Conflict"));
}

/**
 * The statement needs the customer's name: the profile has none and the
 * request didn't carry one.
 */
export class CustomerWithdrawalNameRequired extends Schema.TaggedError<CustomerWithdrawalNameRequired>()(
  "CustomerWithdrawalNameRequired",
  {}
) {
  static schema = this.pipe(HttpApiSchema.status("UnprocessableEntity"));
}

const withdrawalUnitCount = Schema.Int.check(Schema.isGreaterThan(0));

/**
 * How the refund relates to the amount paid: all of it before the service
 * starts, or whenever the customer never asked for it within the withdrawal
 * period; otherwise the share of `total` days or hours not yet started.
 */
export const CustomerWithdrawalRefundBasis = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("full") }),
  Schema.Struct({
    kind: Schema.Literal("partial"),
    unit: Schema.Literals(["day", "hour"]),
    unstarted: withdrawalUnitCount,
    total: withdrawalUnitCount,
  }),
]).annotate({ identifier: "CustomerWithdrawalRefundBasis" });
export type CustomerWithdrawalRefundBasis =
  typeof CustomerWithdrawalRefundBasis.Type;

const withdrawalRefundTermsFields = {
  paidAmount: Money,
  refundAmount: Money,
  refundBasis: CustomerWithdrawalRefundBasis,
  /** Echo this key on confirmation to accept the displayed refund terms. */
  refundTermsKey: Schema.String,
  /** The end of the withdrawal period, exclusive. */
  periodEndsAt: isoInstant,
};

/** What the customer confirms before withdrawing from an order. */
export const CustomerWithdrawalQuote = Schema.Struct({
  contractId: CustomerReservationOrderId,
  /** Names the order in the statement, in the requested language. */
  contractLabel: Schema.String,
  /** The customer's profile name, absent from a profile without one. */
  customerName: Schema.NullOr(Schema.String),
  /** Where the receipt of the withdrawal is sent: the login email. */
  receiptEmail: Schema.String,
  ...withdrawalRefundTermsFields,
}).annotate({ identifier: "CustomerWithdrawalQuote" });
export type CustomerWithdrawalQuote = typeof CustomerWithdrawalQuote.Type;

/** The displayed refund terms no longer match the live quote. */
export class CustomerWithdrawalRefundChanged extends Schema.TaggedError<CustomerWithdrawalRefundChanged>()(
  "CustomerWithdrawalRefundChanged",
  { quote: Schema.Struct(withdrawalRefundTermsFields) }
) {
  static schema = this.pipe(HttpApiSchema.status("Conflict"));
}

/** The confirmation of a submitted withdrawal; the receipt email follows. */
export const CustomerWithdrawalReceipt = Schema.Struct({
  withdrawalId: Schema.String,
  submittedAt: isoInstant,
  refundAmount: Money,
  receiptEmail: Schema.String,
}).annotate({ identifier: "CustomerWithdrawalReceipt" });
export type CustomerWithdrawalReceipt = typeof CustomerWithdrawalReceipt.Type;

/**
 * Withdraws from the order: `locale` is the language of the statement and
 * its receipt. Submitting again answers the recorded withdrawal's receipt.
 */
export const WithdrawFromCustomerReservation = Schema.Struct({
  locale: CustomerLocale,
  /** Required to record a new withdrawal. A recorded withdrawal can be retried without it. */
  refundTermsKey: Schema.optionalKey(Schema.String),
  /**
   * The name the customer typed for the statement when the profile has
   * none. The server trims it, treats a blank one as absent, and ignores it
   * when the profile name is known.
   */
  customerName: Schema.optionalKey(Schema.String),
}).annotate({
  identifier: "WithdrawFromCustomerReservation",
  parseOptions: customerInputParseOptions,
});

/**
 * Where the reopened page's payment returns the customer. Like a checkout
 * submission, the last request that hands out the order's payment page
 * decides.
 */
export const ReopenCustomerPaymentPage = Schema.Struct({
  /** Absent: the payment returns to the Workspace site's status page. */
  returnTarget: Schema.optionalKey(CustomerCheckoutReturnTarget),
}).annotate({
  identifier: "ReopenCustomerPaymentPage",
});

/**
 * Pays an order again after its payment failed, was cancelled or expired:
 * the checkout continues in `locale`, the language the app shows it in.
 */
export const RetryCustomerPayment = Schema.Struct({
  locale: CustomerLocale,
}).annotate({
  identifier: "RetryCustomerPayment",
});

/**
 * What the order is for and the invoice it needs, as the review shows it:
 * the city of a personal invoice, or the name of the company a business
 * invoice is for.
 */
export const CustomerPaymentRetryBilling = Schema.Union([
  Schema.Struct({
    purpose: Schema.Literal("personal"),
    invoice: Schema.Literal("none"),
  }),
  Schema.Struct({
    purpose: Schema.Literal("personal"),
    invoice: Schema.Literal("requested"),
    city: Schema.String,
  }),
  Schema.Struct({
    purpose: Schema.Literal("business"),
    invoice: Schema.Literal("required"),
    legalName: Schema.String,
  }),
]).annotate({ identifier: "CustomerPaymentRetryBilling" });
export type CustomerPaymentRetryBilling =
  typeof CustomerPaymentRetryBilling.Type;

/**
 * Who the order is for and the invoice it needs, kept as it was booked, for
 * the review to show. `self`: the account's own profile is the contact;
 * `someone-else`: `contact` is the customer the account booked for.
 */
export const CustomerPaymentRetryDetails = Schema.Struct({
  bookingFor: Schema.Literals(["self", "someone-else"]),
  contact: Schema.Struct({ name: Schema.String, email: Schema.String }),
  billing: CustomerPaymentRetryBilling,
  /**
   * The order takes only a card entered on the payment page, so don't offer
   * the account's saved cards: an order an AI agent booked refuses them.
   */
  savedCardsUnavailable: Schema.optionalKey(Schema.Literal(true)),
}).annotate({ identifier: "CustomerPaymentRetryDetails" });
export type CustomerPaymentRetryDetails =
  typeof CustomerPaymentRetryDetails.Type;

/**
 * The order's checkout to pay again, with the details it keeps. They can't
 * be changed here: booking again is the way to change them.
 */
export const CustomerPaymentRetry = Schema.Struct({
  ...CustomerCheckout.fields,
  details: CustomerPaymentRetryDetails,
}).annotate({ identifier: "CustomerPaymentRetry" });
export type CustomerPaymentRetry = typeof CustomerPaymentRetry.Type;

/**
 * The payment provider's page of the order's unpaid payment, opened again
 * for a customer who left it. It is the page the payment already opened:
 * opening it starts no new payment.
 */
export const CustomerPaymentPage = Schema.Struct({
  url: Schema.NonEmptyString.annotate({
    description: "The payment provider's page to open in a browser.",
  }),
}).annotate({ identifier: "CustomerPaymentPage" });
export type CustomerPaymentPage = typeof CustomerPaymentPage.Type;

/** An invitation sent again, and when the next resend is accepted. */
export const CustomerInvitationResent = Schema.Struct({
  invitationSentAt: isoInstant,
  resendAvailableAt: isoInstant,
}).annotate({ identifier: "CustomerInvitationResent" });
export type CustomerInvitationResent = typeof CustomerInvitationResent.Type;

/**
 * An order someone else booked that invited the signed-in account's
 * verified email address. It carries what the invited person may see: the
 * space, when the door code works, and who booked it; never the price, the
 * invoice, or the other people.
 */
export const CustomerInvitedReservation = Schema.Struct({
  orderId: CustomerReservationOrderId,
  product: CustomerReservationProduct,
  /** The catalog name of `product` in the request's locale. */
  productName: Schema.optional(Schema.String),
  status: CustomerReservationStatus,
  /** Null when the provider's time can't be read. */
  accessStartsAt: Schema.NullOr(isoInstant),
  accessEndsAt: Schema.NullOr(isoInstant),
  /** The booker's name; null when it couldn't be read. */
  bookedBy: Schema.Struct({ name: Schema.NullOr(Schema.String) }),
  /**
   * The door code of a confirmed order whose access starts by today in
   * Prague and hasn't ended, as in the account's own history.
   */
  todayAccess: Schema.optional(CustomerReservationAccess),
}).annotate({ identifier: "CustomerInvitedReservation" });
export type CustomerInvitedReservation = typeof CustomerInvitedReservation.Type;

/**
 * The orders the signed-in account is invited to: current until their
 * access ends, past once ended or cancelled.
 */
export const CustomerInvitedReservations = Schema.Struct({
  current: Schema.Array(CustomerInvitedReservation),
  past: Schema.Array(CustomerInvitedReservation),
}).annotate({ identifier: "CustomerInvitedReservations" });
export type CustomerInvitedReservations =
  typeof CustomerInvitedReservations.Type;

const InviteeParams = {
  ...OrderParams,
  inviteeId: CustomerReservationInviteeId,
} as const;

/**
 * The signed-in customer's reservations: the history, where the space is,
 * the status, door code and invoice of an order the account booked or whose
 * customer it is, and the payment page of one it hasn't paid yet.
 * The status and door code reads refresh the order, as the website's pages
 * do, and the door code and invoice only the order's customer sees. People
 * an office order invited by email see that order's door code too, and list
 * such orders with `listInvitedReservations`; its booker resends their
 * invitations.
 */
export const CustomerReservationsApi = HttpApiGroup.make("reservations")
  .add(
    HttpApiEndpoint.get("listReservations", "/", {
      /** The language of `productName`; the default locale when absent. */
      query: Schema.Struct({ locale: Schema.optionalKey(CustomerLocale) }),
      success: CustomerReservationHistory,
      error: [
        CustomerAccountLinkRequired.schema,
        CustomerServiceUnavailable.schema,
      ],
    }).annotate(
      OpenApi.Description,
      "Lists the signed-in customer's current and past reservations."
    )
  )
  .add(
    HttpApiEndpoint.get("listInvitedReservations", "/invitations", {
      /** The language of `productName`; the default locale when absent. */
      query: Schema.Struct({ locale: Schema.optionalKey(CustomerLocale) }),
      success: CustomerInvitedReservations,
      error: [CustomerServiceUnavailable.schema],
    }).annotate(
      OpenApi.Description,
      "Lists the reservations the signed-in customer was invited to by email."
    )
  )
  .add(
    HttpApiEndpoint.get("getEstablishment", "/establishment", {
      success: CustomerEstablishment,
    }).annotate(
      OpenApi.Description,
      "Returns where the booked space is: its address, position and map links."
    )
  )
  .add(
    HttpApiEndpoint.get("getReservationStatus", "/:orderId/status", {
      params: OrderParams,
      success: CustomerOrderState,
      error: [
        CustomerReservationNotFound.schema,
        CustomerServiceUnavailable.schema,
      ],
    }).annotate(
      OpenApi.Description,
      "Returns a reservation's current payment and booking status, refreshing the order first."
    )
  )
  .add(
    HttpApiEndpoint.post("reopenPaymentPage", "/:orderId/payment-page", {
      params: OrderParams,
      payload: ReopenCustomerPaymentPage,
      success: CustomerPaymentPage,
      error: [
        CustomerReservationNotFound.schema,
        CustomerPaymentPageClosed.schema,
        CustomerServiceUnavailable.schema,
      ],
    })
      .annotate(
        OpenApi.Description,
        "Returns the payment page of a reservation that is not paid yet."
      )
      .annotate(HttpApi.PayloadParseOptions, customerInputParseOptions)
  )
  .add(
    /**
     * The same order's checkout again, with its details kept and returned
     * in `details`: the terms are confirmed again and `submitCheckout`
     * starts the new payment. A changed price comes back as `price_review`
     * to accept first. It never starts a payment and never books a second
     * spot.
     */
    HttpApiEndpoint.post("retryPayment", "/:orderId/payment-retry", {
      params: OrderParams,
      payload: RetryCustomerPayment,
      success: CustomerPaymentRetry,
      error: [
        CustomerReservationNotFound.schema,
        CustomerPaymentRetryRefused.schema,
        CustomerServiceUnavailable.schema,
      ],
    })
      .annotate(
        OpenApi.Description,
        "Prepares a new checkout for the same order after its payment failed. Submit a ready checkout with submitCheckout; for price_review, call acceptCheckoutPriceChange first."
      )
      .annotate(HttpApi.PayloadParseOptions, customerInputParseOptions)
  )
  .add(
    /**
     * The order's withdrawal quote: the statement's details and the refund,
     * while the customer can withdraw from it now.
     */
    HttpApiEndpoint.get("getWithdrawalQuote", "/:orderId/withdrawal", {
      params: OrderParams,
      /** The language of `contractLabel`; the default locale when absent. */
      query: Schema.Struct({ locale: Schema.optionalKey(CustomerLocale) }),
      success: CustomerWithdrawalQuote,
      error: [
        CustomerReservationNotFound.schema,
        CustomerWithdrawalRefused.schema,
        CustomerFeatureUnavailable.schema,
        CustomerAccountLinkRequired.schema,
        CustomerServiceUnavailable.schema,
      ],
    }).annotate(
      OpenApi.Description,
      "Returns whether the customer may withdraw from a reservation and what would be refunded."
    )
  )
  .add(
    /**
     * Withdraws from the order: the online withdrawal function's "Confirm
     * withdrawal". The receipt email follows; ending the booking and marking
     * the refund happen after it and never fail the request.
     */
    HttpApiEndpoint.post("withdrawFromReservation", "/:orderId/withdrawal", {
      params: OrderParams,
      payload: WithdrawFromCustomerReservation,
      success: CustomerWithdrawalReceipt,
      error: [
        CustomerReservationNotFound.schema,
        CustomerWithdrawalRefused.schema,
        CustomerWithdrawalNameRequired.schema,
        CustomerWithdrawalRefundChanged.schema,
        CustomerFeatureUnavailable.schema,
        CustomerAccountLinkRequired.schema,
        CustomerServiceUnavailable.schema,
      ],
    })
      .annotate(
        OpenApi.Description,
        "Withdraws from a reservation under the consumer withdrawal right."
      )
      .annotate(HttpApi.PayloadParseOptions, customerInputParseOptions)
  )
  .add(
    HttpApiEndpoint.get("getReservationAccess", "/:orderId/access", {
      params: OrderParams,
      success: CustomerReservationAccess,
      error: [
        CustomerReservationNotFound.schema,
        CustomerAccessCodeUnavailable.schema,
        CustomerServiceUnavailable.schema,
      ],
    }).annotate(
      OpenApi.Description,
      "Returns a reservation's door code and access window, from midnight in Prague on the day its access starts. Before that it answers CustomerAccessCodeUnavailable with shownFrom, the instant the code shows from."
    )
  )
  .add(
    /**
     * Sends an invited person's access email again, unchanged: the people
     * of a paid order are fixed. Only the order's booker and customer may.
     */
    HttpApiEndpoint.post(
      "resendInvitation",
      "/:orderId/invitees/:inviteeId/invitation",
      {
        params: InviteeParams,
        success: CustomerInvitationResent,
        error: [
          CustomerReservationNotFound.schema,
          CustomerInvitationResendRefused.schema,
          CustomerServiceUnavailable.schema,
        ],
      }
    ).annotate(
      OpenApi.Description,
      "Resends a reservation invitation email to one invitee."
    )
  )
  .add(
    HttpApiEndpoint.get("getPostOrderInvoiceLink", "/:orderId/invoice-access", {
      params: OrderParams,
      success: CustomerReservationInvoiceLink,
      error: [
        CustomerReservationNotFound.schema,
        CustomerServiceUnavailable.schema,
      ],
    })
      .annotate(
        OpenApi.Description,
        "Returns a private, no-store website path for the signed-in customer to create or resend an eligible reservation invoice. The path contains a reservation access capability and must not be logged or shared."
      )
      .annotateMerge(
        responseHeaders(200, {
          "Cache-Control": {
            description:
              "private, no-store because the response contains an access capability.",
          },
        })
      )
  )
  .add(
    HttpApiEndpoint.get("getReservationInvoice", "/:orderId/invoice", {
      params: OrderParams,
      success: CustomerInvoicePdf,
      error: [
        CustomerReservationNotFound.schema,
        CustomerInvoiceNotIssued.schema,
        CustomerServiceUnavailable.schema,
      ],
    })
      .annotate(
        OpenApi.Description,
        "Downloads a reservation's invoice as a PDF."
      )
      .annotateMerge(
        responseHeaders(200, {
          "Content-Disposition": {
            description:
              'Serves the PDF as an attachment named by the invoice number, as `attachment; filename="<invoice number>.pdf"`.',
          },
        })
      )
  )
  .prefix("/reservations");
