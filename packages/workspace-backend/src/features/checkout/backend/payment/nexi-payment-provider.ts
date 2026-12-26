import { randomUUID } from "node:crypto";
import {
  classifyNexiFailureStatus,
  type ExternalAPIError,
  getNexiPaymentMetadata,
  isDeclinedNexiPaymentOperation,
  isNexiRequestRejection,
  type NetworkError,
  NexiCorrelationIdSchema,
  NexiCurrencySchema,
  NexiCustomerReferenceSchema,
  NexiOrderIdSchema,
  type NexiPaymentMoney,
  NexiService,
  summarizeNexiReturns,
} from "@deskohub/nexi";
import { NEXI_HPP_REQUEST_NOT_SENT_STATUS } from "@deskohub/workspace-domain/features/checkout/payment-fallback";
import {
  hasProviderPaymentActivity,
  hasProviderPaymentMoney,
} from "@deskohub/workspace-domain/features/checkout/provider-order-abandonment";
import { Effect, Schema } from "effect";
import { CheckoutError } from "../checkout/checkout-error";
import { NexiAmountFromWorkspaceMoney } from "./nexi-amount.codec";
import {
  type PaymentProviderAdapter,
  PaymentProviderError,
  type PaymentVerification,
} from "./payment-provider";
import { unpaidOutcomeColumns } from "./unpaid-outcome";

const moneyReturnedByOutcome = {
  kept: undefined,
  not_captured: undefined,
  partly_returned: "partly",
  returned: "fully",
} as const satisfies Record<
  NexiPaymentMoney,
  PaymentVerification["moneyReturned"]
>;

const encodeAmount = Schema.encodeEffect(NexiAmountFromWorkspaceMoney);

/**
 * Why Nexi created no payment page, from its response status, error code, and
 * recognized reason, or the kind of transport failure. The Nexi client has
 * already reduced both code and reason to closed forms that can't echo
 * customer data.
 */
const getCreationFailureStatus = (cause: ExternalAPIError | NetworkError) => {
  if (cause._tag === "NetworkError") {
    if (cause.requestNotSent) return NEXI_HPP_REQUEST_NOT_SENT_STATUS;
    return cause.timedOut ? "hpp_create_timeout" : "hpp_create_network_error";
  }
  if (cause.statusCode === undefined) return "hpp_create_invalid_response";
  return [
    "hpp_create_http",
    cause.statusCode,
    cause.errorCode ?? cause.unrecognizedErrorCode,
    cause.reason,
  ]
    .filter((part) => part !== undefined)
    .join("_");
};

const decodeCurrency = Schema.decodeUnknownEffect(NexiCurrencySchema);

export const makeNexiPaymentProvider = Effect.fnUntraced(function* (
  currencyOverride: typeof NexiCurrencySchema.Type | undefined
) {
  const nexi = yield* NexiService;

  return {
    unconfirmedSessionFailureCode: "nexi_hpp_create_unconfirmed",
    prepareSession: Effect.fn("NexiPaymentProvider.prepareSession")(
      function* (input) {
        const providerOrderId = NexiOrderIdSchema.make(
          input.providerOrderId ??
            (input.scheduledContract
              ? `us${randomUUID().replaceAll("-", "").slice(0, 16)}`
              : `D${BigInt(`0x${randomUUID().replaceAll("-", "")}`)
                  .toString(36)
                  .toUpperCase()}`)
        );
        const { amount, currency } = yield* encodeAmount(
          currencyOverride
            ? { ...input.amount, currency: currencyOverride }
            : input.amount
        ).pipe(
          Effect.mapError(
            (cause) =>
              new CheckoutError({
                code: "checkout_failed",
                message: "Unsupported payment amount.",
                cause,
              })
          )
        );
        const create = Effect.suspend(() =>
          nexi
            .createHostedPaymentPage({
              orderId: providerOrderId,
              ...(input.scheduledContract && {
                scheduledContractEnrollment: input.scheduledContract,
              }),
              correlationId: NexiCorrelationIdSchema.make(input.correlationId),
              amount,
              currency,
              locale: input.locale,
              notificationUrl: input.notificationUrl,
              resultUrl: input.resultUrl,
              cancelUrl: input.cancelUrl,
              ...(input.savedCard && {
                contract: {
                  ...input.savedCard,
                  action: "SUBSEQUENT_PAYMENT" as const,
                  contractType: "CIT" as const,
                },
              }),
              customer: {
                ...input.customer,
                id:
                  input.customer.id === undefined
                    ? undefined
                    : NexiCustomerReferenceSchema.make(input.customer.id),
              },
            })
            .pipe(
              Effect.map(({ orderId, securityToken, hostedPage }) => ({
                providerOrderId: orderId,
                securityToken,
                hostedPage,
              })),
              Effect.mapError((cause) => {
                const rejected = isNexiRequestRejection(cause);
                const requestNotSent =
                  cause._tag === "NetworkError" && cause.requestNotSent;
                return new PaymentProviderError({
                  message: "Nexi hosted payment page creation failed.",
                  cause,
                  creationFailureStatus: getCreationFailureStatus(cause),
                  creationFaulted:
                    cause._tag === "ExternalAPIError" &&
                    cause.statusCode !== undefined &&
                    cause.statusCode >= 500,
                  ...(requestNotSent && {
                    creationRejection: unpaidOutcomeColumns("request_not_sent"),
                  }),
                  ...(rejected && {
                    creationRejection: {
                      failureCode: "nexi_hpp_create_failed",
                    },
                  }),
                });
              })
            )
        );

        return {
          providerOrderId,
          create,
          logFields: { nexiAmount: amount, nexiCurrency: currency },
        };
      }
    ),
    lookup: Effect.fn("NexiPaymentProvider.lookup")(function* (input) {
      const order = yield* nexi
        .getOrder({
          orderId: NexiOrderIdSchema.make(input.providerOrderId),
          correlationId: NexiCorrelationIdSchema.make(input.correlationId),
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new PaymentProviderError({
                message: "Nexi order lookup failed.",
                cause,
                notFound:
                  cause._tag === "ExternalAPIError" && cause.statusCode === 404,
              })
          )
        );
      const amounts = {
        authorizedAmount: order.authorizedAmount,
        capturedAmount: order.capturedAmount,
      };
      const refund = summarizeNexiReturns(order.operations);
      const hasActivity = hasProviderPaymentActivity({
        ...amounts,
        operationCount: order.operations.length,
      });
      return {
        hasActivity,
        canRetry:
          order.operations.every(isDeclinedNexiPaymentOperation) &&
          !hasProviderPaymentActivity({ ...amounts, operationCount: 0 }),
        canFallback:
          input.expectedAmount !== undefined &&
          order.reportedStatus?.orderId === input.providerOrderId &&
          order.amount === String(input.expectedAmount.value) &&
          order.currency ===
            (currencyOverride ?? input.expectedAmount.currency) &&
          !hasProviderPaymentActivity({
            authorizedAmount: order.reportedStatus.authorizedAmount,
            capturedAmount: order.reportedStatus.capturedAmount,
            operationCount: order.operations.length,
          }) &&
          order.reportedStatus.lastOperationType === undefined &&
          order.reportedStatus.lastOperationTime === undefined,
        diagnostics: {
          lastOperationType: order.lastOperationType,
          operations: order.operations.map(
            ({ operationType, operationResult }) =>
              `${operationType ?? "?"}:${operationResult ?? "?"}`
          ),
        },
        ...(refund && { refund }),
      };
    }),
    verify: Effect.fn("NexiPaymentProvider.verify")(function* (input) {
      const currency = yield* decodeCurrency(input.amount.currency).pipe(
        Effect.mapError(
          (cause) =>
            new PaymentProviderError({
              message: "Payment attempt has an invalid Nexi currency.",
              cause,
              invalidInput: true,
            })
        )
      );
      const verification = yield* nexi
        .verifyPaymentOutcome({
          orderId: NexiOrderIdSchema.make(input.providerOrderId),
          correlationId: NexiCorrelationIdSchema.make(input.correlationId),
          amount: String(input.amount.value),
          currency: currencyOverride ?? currency,
          securityToken: input.securityToken,
          deadline: input.deadline,
          ...(input.patient && { patient: true }),
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new PaymentProviderError({
                message: "Nexi payment outcome verification failed.",
                cause,
              })
          )
        );
      const metadata = getNexiPaymentMetadata(verification);
      const observation = {
        ...metadata,
        mismatches: verification.mismatches,
        providerOrderStatus: verification.provider.orderStatus,
        hasActivity: hasProviderPaymentActivity(verification.provider),
        mayHoldMoney:
          !verification.provider.operationsHoldNoMoney ||
          hasProviderPaymentMoney(verification.provider),
        moneyReturned: moneyReturnedByOutcome[verification.provider.money],
      };
      if (verification.status === "failure") {
        return {
          ...observation,
          status: verification.status,
          terminalState: classifyNexiFailureStatus(metadata.providerStatus),
          failureCode: "nexi_payment_failed",
        };
      }
      return { ...observation, status: verification.status };
    }),
  } satisfies PaymentProviderAdapter;
});
