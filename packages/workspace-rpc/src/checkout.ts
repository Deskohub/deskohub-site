import { supportedLocales } from "@deskohub/i18n/locale-registry";
import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { Mutation } from "./cache-tags";
import { CallerContext } from "./caller";
import { RetiringArray } from "./retiring-array";

const PayStateToken = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+){3}$/)
).pipe(Schema.brand("PayStateToken"));

export const OpenPayStateRequest = Schema.Struct({
  payState: PayStateToken,
  reservationKind: Schema.optionalKey(
    Schema.Literals(["cowork", "meeting-room", "office", "table"])
  ),
});

export class PayStateRejected extends Schema.TaggedError<PayStateRejected>()(
  "PayStateRejected",
  {}
) {}

const discountCodeFields = {
  payStateToken: Schema.NonEmptyString,
  release: Schema.Struct({
    calendarSales: Schema.Boolean,
    customerDiscounts: Schema.Boolean,
    discountCodes: Schema.Boolean,
    referrals: Schema.Boolean,
  }),
};

export const ApplyCheckoutDiscountCodeRequest = Schema.Struct({
  ...discountCodeFields,
  submittedCode: Schema.String,
});

export const ClearCheckoutDiscountCodeRequest =
  Schema.Struct(discountCodeFields);

export const PreparePayStateRequest = Schema.Struct({
  submission: Schema.JsonObject,
  release: Schema.Struct({
    ...discountCodeFields.release.fields,
    coworkPasses: Schema.Boolean,
    office: Schema.Boolean,
    teamTable: Schema.Boolean,
    overnight: Schema.Boolean,
  }),
  referralCode: Schema.optionalKey(Schema.String),
  analyticsConsent: Schema.optionalKey(
    Schema.Struct({
      decision: Schema.Literals(["grant", "withdraw"]),
      locale: Schema.Literals(supportedLocales),
      decidedAt: Schema.optionalKey(Schema.String),
      documentHash: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
    })
  ),
  marketingDocumentHash: Schema.optionalKey(
    Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))
  ),
});

export const PreparePaymentRetryRequest = Schema.Struct({
  orderId: Schema.NonEmptyString,
  mockPayments: Schema.optionalKey(Schema.Literal(true)),
  connectionFallback: Schema.optionalKey(Schema.Literal(true)),
  release: PreparePayStateRequest.fields.release,
});

const PaymentRetryStart = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("ready"),
    payUrl: Schema.NonEmptyString,
  }),
  Schema.Struct({
    state: Schema.Literals(["spot_unavailable", "payment_settling", "refused"]),
  }),
]);

const paymentMethod = Schema.Literals(["card", "qr"]);
const paymentProvider = Schema.Literals(["nexi", "mock", "fallback"]);
const paymentRelease = PreparePayStateRequest.fields.release;
const paymentDocument = Schema.Struct({
  path: Schema.NonEmptyString,
  hash: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
});

const paymentDocuments = Schema.Struct({
  termsAndConditions: paymentDocument,
  operatingRules: paymentDocument,
});

export const SubmitReservationRequest = Schema.Struct({
  payStateToken: Schema.NonEmptyString,
  legalConsent: Schema.optionalKey(Schema.Boolean),
  earlyPerformanceConsent: Schema.optionalKey(Schema.Boolean),
  savedCardId: Schema.optionalKey(
    Schema.NonEmptyString.check(Schema.isMaxLength(18))
  ),
  method: Schema.optionalKey(paymentMethod),
  provider: paymentProvider,
  release: paymentRelease,
  referralCode: Schema.optionalKey(Schema.String),
  documents: paymentDocuments,
});

export const ContinueReservationPaymentRequest = Schema.Struct({
  orderId: Schema.NonEmptyString,
  documents: paymentDocuments,
  method: paymentMethod,
  provider: paymentProvider,
  release: paymentRelease,
});

const paymentAnalyticsAttempt = Schema.Struct({
  id: Schema.NonEmptyString,
  workspaceReservationId: Schema.NullOr(Schema.NonEmptyString),
  provider: Schema.Literals(["nexi", "mock", "internal", "fio"]),
  amount: Schema.Struct({
    value: Schema.Int,
    exponent: Schema.Int,
    currency: Schema.NonEmptyString,
  }),
});

export const PaymentAnalytics = Schema.Union([
  Schema.Struct({
    kind: Schema.Literals(["started", "completed"]),
    attempt: paymentAnalyticsAttempt,
    timestamp: Schema.NonEmptyString,
  }),
  Schema.Struct({
    kind: Schema.Literal("failed"),
    attempt: paymentAnalyticsAttempt,
    timestamp: Schema.NonEmptyString,
    failureReason: Schema.TemplateLiteral([
      Schema.Literals(["nexi", "mock"]),
      "_",
      Schema.String,
    ]),
  }),
]);

/**
 * A queue message the backend produced during the call. The caller
 * publishes it to the live queue topic with the same idempotency key.
 */
export const CheckoutQueuePublication = Schema.Struct({
  topic: Schema.Literals([
    "workspace-paid-fulfillment",
    "workspace-fio-account-poll",
    "workspace-late-payment-recovery",
  ]),
  message: Schema.JsonObject,
  options: Schema.Struct({
    idempotencyKey: Schema.NonEmptyString,
    delaySeconds: Schema.optionalKey(Schema.Number),
    retentionSeconds: Schema.optionalKey(Schema.Number),
  }),
});

const ContinueReservationPaymentResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("redirect"),
    redirectUrl: Schema.NonEmptyString,
  }),
  Schema.Struct({ status: Schema.Literal("qr_pending") }),
  Schema.Struct({ status: Schema.Literal("unavailable") }),
]);

const SubmitReservationResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("redirect"),
    redirectUrl: Schema.NonEmptyString,
    statusUrl: Schema.optionalKey(Schema.NonEmptyString),
    paid: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.Struct({
    status: Schema.Literal("qr_pending"),
    statusUrl: Schema.NonEmptyString,
  }),
  Schema.Struct({
    status: Schema.Literal("pricing_changed"),
    changedKeys: Schema.JsonObject,
    freshSummary: Schema.JsonObject,
    freshPayUrl: Schema.NonEmptyString,
  }),
  Schema.Struct({ status: Schema.Literal("in_progress") }),
  Schema.Struct({
    status: Schema.Literal("spot_unavailable"),
    date: Schema.NonEmptyString,
    reservation: Schema.Union([
      Schema.Struct({
        kind: Schema.Literal("cowork"),
        entryTier: Schema.Literals([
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
    ]),
  }),
  Schema.Struct({
    status: Schema.Literal("rejected"),
    reason: Schema.Literals([
      "checkout_failed",
      "entry_pack_unavailable",
      "cowork_offer_replaced",
      "cowork_reservation_ended",
      "office_reservation_ended",
      "meeting_room_reservation_ended",
      "table_reservation_ended",
      "legal_consent_required",
      "early_performance_consent_required",
    ]),
  }),
]);

const PaymentPageReopening = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("opened"),
    providerRedirectUrl: Schema.NonEmptyString,
  }),
  Schema.Struct({ state: Schema.Literal("not_found") }),
  Schema.Struct({
    state: Schema.Literal("closed"),
    reason: Schema.Literals([
      "paid",
      "late_payment",
      "released",
      "no_active_attempt",
      "window_elapsed",
    ]),
  }),
]);

export const RefreshReservationStatusRequest = Schema.Struct({
  orderId: Schema.NonEmptyString,
  returnOutcome: Schema.Literals(["success", "cancelled", "unknown"]),
  includeSupportContact: Schema.optionalKey(Schema.Boolean),
  provider: paymentProvider,
  release: Schema.Struct({ seatingMap: Schema.Boolean }),
});

/** A hosted payment's return, to find the app screen its checkout came from. */
export const PaymentReturnDestinationRequest = Schema.Struct({
  orderId: Schema.NonEmptyString,
  passReturnTarget: Schema.optionalKey(
    Schema.Literals(["native-app", "web-app"])
  ),
});

/** The order's status could not be read, even without refreshing it. */
export class CheckoutStatusUnavailable extends Schema.TaggedError<CheckoutStatusUnavailable>()(
  "CheckoutStatusUnavailable",
  {}
) {}

/** Why the backend declined to process a Nexi notification. */
export const nexiWebhookFailures = [
  "inactive_provider",
  "parse_failed",
  "unknown_order",
  "unsupported_order_kind",
  "missing_security_token",
  "invalid_currency",
  "verification_failed",
  "verification_mismatch",
  "late_payment",
  "late_payment_recovery_failed",
  "refund_reconciliation_failed",
  "transition_failed",
  "fulfillment_failed",
] as const;

export const NexiWebhookRequest = Schema.Struct({
  /** The notification body exactly as Nexi sent it. */
  notification: Schema.Json,
});

/** A webhook also records payments that ended abandoned. */
export const WebhookPaymentAnalytics = Schema.Union([
  PaymentAnalytics,
  Schema.Struct({
    kind: Schema.Literal("abandoned"),
    attempt: paymentAnalyticsAttempt,
    timestamp: Schema.NonEmptyString,
  }),
]);

const NexiWebhookResult = Schema.Struct({
  status: Schema.Literals(["accepted", "duplicate"]),
  orderId: Schema.optionalKey(Schema.String),
  eventId: Schema.optionalKey(Schema.String),
});

/**
 * The backend refused a Nexi notification. Queue messages and analytics
 * recorded before the refusal still reach the caller, which publishes them.
 * `unsupported_order_kind` means the backend has no handler for the order's
 * kind and wrote nothing; every kind settles on the backend today.
 */
export class NexiWebhookRefused extends Schema.TaggedError<NexiWebhookRefused>()(
  "NexiWebhookRefused",
  {
    failure: Schema.Literals(nexiWebhookFailures),
    eventId: Schema.optionalKey(Schema.String),
    orderId: Schema.optionalKey(Schema.String),
    analytics: Schema.Array(WebhookPaymentAnalytics),
    publications: RetiringArray(CheckoutQueuePublication),
  }
) {}

export const MockPaymentCapability = Schema.Struct({
  paymentId: Schema.String,
  token: Schema.String,
});

export const MockPaymentDecision = Schema.Struct({
  ...MockPaymentCapability.fields,
  decision: Schema.Literals(["approved", "declined"]),
});

export class MockPaymentUnavailable extends Schema.TaggedError<MockPaymentUnavailable>()(
  "MockPaymentUnavailable",
  {}
) {}

export class MockPaymentWebhookRefused extends Schema.TaggedError<MockPaymentWebhookRefused>()(
  "MockPaymentWebhookRefused",
  {
    failure: Schema.Literals(nexiWebhookFailures),
    eventId: Schema.optionalKey(Schema.String),
    orderId: Schema.optionalKey(Schema.String),
    analytics: Schema.Array(WebhookPaymentAnalytics),
    publications: RetiringArray(CheckoutQueuePublication),
  }
) {}

export class CheckoutRpcs extends RpcGroup.make(
  Rpc.make("Checkout.submitReservation", {
    payload: SubmitReservationRequest,
    success: Mutation(
      Schema.Struct({
        checkout: SubmitReservationResult,
        analytics: Schema.Array(PaymentAnalytics),
        forgetReferral: Schema.Boolean,
        publications: RetiringArray(CheckoutQueuePublication),
      })
    ),
    error: PayStateRejected,
  }),
  Rpc.make("Checkout.continueReservationPayment", {
    payload: ContinueReservationPaymentRequest,
    success: Mutation(
      Schema.Struct({
        checkout: ContinueReservationPaymentResult,
        analytics: Schema.Array(PaymentAnalytics),
        publications: RetiringArray(CheckoutQueuePublication),
      })
    ),
    error: PayStateRejected,
  }),
  Rpc.make("Checkout.preparePaymentRetry", {
    payload: PreparePaymentRetryRequest,
    success: Mutation(
      Schema.Struct({
        retry: PaymentRetryStart,
        cleanup: RetiringArray(
          Schema.Struct({
            orderId: Schema.NonEmptyString,
            reservationHoldExpiresAt: Schema.NonEmptyString,
          })
        ),
      })
    ),
    error: PayStateRejected,
  }),
  Rpc.make("Checkout.authorizeMockPayment", {
    payload: MockPaymentCapability,
    success: Schema.Boolean,
    error: MockPaymentUnavailable,
  }),
  Rpc.make("Checkout.decideMockPayment", {
    payload: MockPaymentDecision,
    success: Schema.Struct({ returnUrl: Schema.optionalKey(Schema.String) }),
    error: MockPaymentUnavailable,
  }),
  Rpc.make("Checkout.processMockPaymentWebhook", {
    payload: NexiWebhookRequest,
    success: Mutation(
      Schema.Struct({
        result: NexiWebhookResult,
        analytics: Schema.Array(WebhookPaymentAnalytics),
        publications: RetiringArray(CheckoutQueuePublication),
      })
    ),
    error: MockPaymentWebhookRefused,
  }),
  Rpc.make("Checkout.processNexiWebhook", {
    payload: NexiWebhookRequest,
    success: Mutation(
      Schema.Struct({
        result: NexiWebhookResult,
        analytics: Schema.Array(WebhookPaymentAnalytics),
        publications: RetiringArray(CheckoutQueuePublication),
      })
    ),
    error: NexiWebhookRefused,
  }),
  Rpc.make("Checkout.reopenPaymentPage", {
    payload: Schema.Struct({
      orderId: Schema.NonEmptyString,
      mockPayments: Schema.optionalKey(Schema.Literal(true)),
    }),
    success: Mutation(PaymentPageReopening),
    error: PayStateRejected,
  }),
  Rpc.make("Checkout.preparePayState", {
    payload: PreparePayStateRequest,
    success: Mutation(Schema.JsonObject),
    error: PayStateRejected,
  }),
  Rpc.make("Checkout.openPayState", {
    payload: OpenPayStateRequest,
    success: Schema.JsonObject,
    error: PayStateRejected,
  }),
  Rpc.make("Checkout.reissuePayState", {
    payload: OpenPayStateRequest,
    success: Mutation(Schema.Struct({ payUrl: Schema.NonEmptyString })),
    error: PayStateRejected,
  }),
  Rpc.make("Checkout.applyDiscountCode", {
    payload: ApplyCheckoutDiscountCodeRequest,
    success: Mutation(Schema.JsonObject),
    error: PayStateRejected,
  }),
  Rpc.make("Checkout.clearDiscountCode", {
    payload: ClearCheckoutDiscountCodeRequest,
    success: Mutation(Schema.JsonObject),
    error: PayStateRejected,
  }),
  Rpc.make("Checkout.paymentReturnDestination", {
    payload: PaymentReturnDestinationRequest,
    success: Schema.Struct({
      destination: Schema.optionalKey(Schema.NonEmptyString),
    }),
    error: CheckoutStatusUnavailable,
  }),
  Rpc.make("Checkout.refreshReservationStatus", {
    payload: RefreshReservationStatusRequest,
    success: Mutation(
      Schema.Struct({
        authorized: Schema.Boolean,
        /** The domain `CheckoutStatusSnapshot` in its JSON encoding. */
        status: Schema.JsonObject,
        analytics: Schema.Array(PaymentAnalytics),
        publications: RetiringArray(CheckoutQueuePublication),
      })
    ),
    error: CheckoutStatusUnavailable,
  })
).middleware(CallerContext) {}
