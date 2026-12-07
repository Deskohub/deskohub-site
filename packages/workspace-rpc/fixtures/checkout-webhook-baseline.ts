import { Cause, Effect, Exit, Option, Schema } from "effect-rpc-baseline";
import { RpcMessage, RpcSerialization } from "effect-rpc-baseline/rpc";
import type { readBaseline } from "./baseline-reader";

const InvalidCaller = Schema.TaggedStruct("InvalidCallerHeaders", {});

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

const WebhookPaymentAnalytics = Schema.Union([
  Schema.Union([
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
  ]),
  Schema.Struct({
    kind: Schema.Literal("abandoned"),
    attempt: paymentAnalyticsAttempt,
    timestamp: Schema.NonEmptyString,
  }),
]);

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

const webhook = {
  request: Schema.Struct({ notification: Schema.Json }),
  success: Schema.Struct({
    result: Schema.Struct({
      result: Schema.Struct({
        status: Schema.Literals(["accepted", "duplicate"]),
        orderId: Schema.optionalKey(Schema.String),
        eventId: Schema.optionalKey(Schema.String),
      }),
      analytics: Schema.Array(WebhookPaymentAnalytics),
      publications: Schema.Array(CheckoutQueuePublication),
    }),
    invalidated: Schema.Array(Schema.String),
  }),
  error: Schema.TaggedStruct("NexiWebhookRefused", {
    failure: Schema.Literals([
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
    ]),
    eventId: Schema.optionalKey(Schema.String),
    orderId: Schema.optionalKey(Schema.String),
    analytics: Schema.Array(WebhookPaymentAnalytics),
    publications: Schema.Array(CheckoutQueuePublication),
  }),
};

const mockCapability = Schema.Struct({
  paymentId: Schema.String,
  token: Schema.String,
});
const mockUnavailable = Schema.TaggedStruct("MockPaymentUnavailable", {});
const emailRequest = Schema.Struct({
  body: Schema.NullOr(Schema.String),
  id: Schema.NullOr(Schema.String),
  timestamp: Schema.NullOr(Schema.String),
  signature: Schema.NullOr(Schema.String),
});
const emailError = Schema.TaggedStruct("EmailWebhookRefused", {
  status: Schema.Literals([400, 401, 500]),
  code: Schema.String,
  logsOnly: Schema.optionalKey(Schema.Boolean),
});
type WireSchema = Schema.Top & { readonly DecodingServices: never };
const contracts = new Map<
  string,
  { request: WireSchema; success: WireSchema; error: WireSchema }
>([
  ["Checkout.processNexiWebhook", webhook],
  [
    "Checkout.processMockPaymentWebhook",
    {
      ...webhook,
      error: Schema.TaggedStruct("MockPaymentWebhookRefused", {
        failure: webhook.error.fields.failure,
        eventId: webhook.error.fields.eventId,
        orderId: webhook.error.fields.orderId,
        analytics: webhook.error.fields.analytics,
        publications: webhook.error.fields.publications,
      }),
    },
  ],
  [
    "Checkout.authorizeMockPayment",
    {
      request: mockCapability,
      success: Schema.Boolean,
      error: mockUnavailable,
    },
  ],
  [
    "Checkout.decideMockPayment",
    {
      request: Schema.Struct({
        ...mockCapability.fields,
        decision: Schema.Literals(["approved", "declined"]),
      }),
      success: Schema.Struct({ returnUrl: Schema.optionalKey(Schema.String) }),
      error: mockUnavailable,
    },
  ],
  [
    "EmailWebhooks.receiveResend",
    {
      request: emailRequest,
      success: Schema.Union([
        Schema.Struct({ status: Schema.Literal("processed") }),
        Schema.Struct({
          status: Schema.Literal("ignored"),
          reason: Schema.String,
        }),
      ]),
      error: emailError,
    },
  ],
  [
    "EmailWebhooks.receivePostHog",
    {
      request: emailRequest,
      success: Schema.Struct({
        status: Schema.Literals(["polled", "not-configured"]),
        reason: Schema.optionalKey(Schema.String),
      }),
      error: emailError,
    },
  ],
]);

export const readCheckoutWebhookBaseline = Effect.runSync(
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
      const contract = contracts.get(tag);
      if (!contract) throw new Error(`Unexpected webhook baseline tag: ${tag}`);
      switch (kind) {
        case "request-payload":
          return decode(contract.request)(bytes);
        case "success":
          return decode(contract.success)(bytes);
        case "rejected":
          return decode(contract.error)(bytes);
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
              payload: decode(contract.request)(message.payload),
            };
          }
          if (message._tag !== "Exit")
            throw new Error("Expected a baseline exit");
          const failure = Schema.Union([contract.error, InvalidCaller]);
          const exit = decode(
            Schema.Exit(contract.success, failure, Schema.Defect())
          )(message.exit);
          return {
            _tag: message._tag,
            requestId: message.requestId,
            exit: Exit.isSuccess(exit)
              ? { _tag: "Success", value: exit.value }
              : {
                  _tag: "Failure",
                  error: Schema.decodeUnknownSync(
                    Schema.Struct({ _tag: Schema.String })
                  )(Option.getOrThrow(Cause.findErrorOption(exit.cause)))._tag,
                },
          };
        }
      }
    };
  }).pipe(Effect.provide(RpcSerialization.layerSchemaBinary()))
);
