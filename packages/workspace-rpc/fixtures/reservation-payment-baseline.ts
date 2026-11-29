import { Cause, Effect, Exit, Option, Schema } from "effect-rpc-baseline";
import { RpcMessage, RpcSerialization } from "effect-rpc-baseline/rpc";
import type { readBaseline } from "./baseline-reader";

const InvalidCaller = Schema.TaggedStruct("InvalidCallerHeaders", {});
const paymentMethod = Schema.Literals(["card", "qr"]);
const paymentProvider = Schema.Literals(["nexi", "mock", "fallback"]);
const paymentRelease = Schema.Struct({
  calendarSales: Schema.Boolean,
  customerDiscounts: Schema.Boolean,
  discountCodes: Schema.Boolean,
  referrals: Schema.Boolean,
  coworkPasses: Schema.Boolean,
  office: Schema.Boolean,
  teamTable: Schema.Boolean,
  overnight: Schema.Boolean,
});
const paymentDocument = Schema.Struct({
  path: Schema.NonEmptyString,
  hash: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
});

const paymentDocuments = Schema.Struct({
  termsAndConditions: paymentDocument,
  operatingRules: paymentDocument,
});

const SubmitReservationRequest = Schema.Struct({
  payStateToken: Schema.NonEmptyString,
  legalConsent: Schema.optionalKey(Schema.Boolean),
  earlyPerformanceConsent: Schema.optionalKey(Schema.Boolean),
  method: Schema.optionalKey(paymentMethod),
  provider: paymentProvider,
  release: paymentRelease,
  referralCode: Schema.optionalKey(Schema.String),
  documents: paymentDocuments,
});

const ContinueReservationPaymentRequest = Schema.Struct({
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

const PaymentAnalytics = Schema.Union([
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
const CheckoutQueuePublication = Schema.Struct({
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

const errors = Schema.TaggedStruct("PayStateRejected", {});
const submit = {
  request: SubmitReservationRequest,
  success: Schema.Struct({
    result: Schema.Struct({
      checkout: SubmitReservationResult,
      analytics: Schema.Array(PaymentAnalytics),
      forgetReferral: Schema.Boolean,
      publications: Schema.Array(CheckoutQueuePublication),
    }),
    invalidated: Schema.Array(Schema.String),
  }),
  error: errors,
};
const continuation = {
  request: ContinueReservationPaymentRequest,
  success: Schema.Struct({
    result: Schema.Struct({
      checkout: ContinueReservationPaymentResult,
      analytics: Schema.Array(PaymentAnalytics),
      publications: Schema.Array(CheckoutQueuePublication),
    }),
    invalidated: Schema.Array(Schema.String),
  }),
  error: errors,
};

export const readReservationPaymentBaseline = Effect.runSync(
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
      const schemas =
        tag === "Checkout.submitReservation" ? submit : continuation;
      switch (kind) {
        case "request-payload":
          return decode(schemas.request)(bytes);
        case "success":
          return decode(schemas.success)(bytes);
        case "rejected":
          return decode(schemas.error)(bytes);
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
