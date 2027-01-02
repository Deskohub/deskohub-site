import { getLocaleDefinition } from "@deskohub/i18n/locale-registry";
import {
  Context,
  DateTime,
  Effect,
  Layer,
  Match,
  Option,
  Schema,
} from "effect";
import { FetchHttpClient } from "effect/http";
import { NexiRuntimeConfig } from "../config";
import { ExternalAPIError, NetworkError } from "../errors";
import type {
  CreateHostedPaymentPageRequest,
  CreateMerchantInitiatedPaymentRequest,
  Operation,
  OrderResponse,
  OrderStatus,
} from "../generated/effect.gen";
import {
  findEndingNexiPaymentOperation,
  isMoneylessNexiPaymentOperation,
  isNexiFailureResult,
  mayHoldNexiPayment,
  summarizeKeptNexiMoney,
} from "../payment-operations";
import type {
  CreateHostedPaymentPageInput,
  CreateMerchantInitiatedPaymentInput,
  DeactivateNexiContractInput,
  GetNexiOperationInput,
  GetNexiOrderInput,
  ListNexiCustomerContractsInput,
  ListNexiOperationsInput,
  ListNexiOrdersInput,
  NexiCardContract,
  NexiOperation,
  NexiOrder,
  NexiOrderId,
  NexiPaymentMoney,
  PaymentOutcomeStatus,
  PaymentVerificationResult,
  VerifyPaymentOutcomeInput,
} from "../types";
import {
  NexiAmountSchema,
  NexiContractFrequencyDaysSchema,
  NexiOperationIdSchema,
  NexiOrderIdSchema,
  toNexiCardContract,
} from "../types";
import { NexiGeneratedClient } from "./api";
import { toHostedPageLanguage } from "./hosted-page-language";
import {
  getNexiPatientLookupDeadline,
  nexiPatientLookupMaxRequestedDelay,
  nexiPatientRetryPolicy,
  nexiRetryPolicy,
} from "./request-policy";

const DEFAULT_PAYMENT_SERVICE = "CARDS";
const DEFAULT_CAPTURE_TYPE = "IMPLICIT";
const DEFAULT_ACTION_TYPE = "PAY";
const CONTRACT_ENROLLMENT_ACTION_TYPE = "VERIFY";
const CARD_PAYMENT_METHOD = "CARD";
const AUTHORIZATION_OPERATION_TYPE = "AUTHORIZATION";
const CAPTURE_OPERATION_TYPE = "CAPTURE";
const EXECUTED_OPERATION_RESULT = "EXECUTED";

const decodeProviderIdentifier = <A>(
  schema: Schema.Codec<A, string>,
  operation: string
) =>
  Effect.fn(operation)((value: string) =>
    Schema.decodeEffect(schema)(value).pipe(
      Effect.mapError(
        (cause) =>
          new ExternalAPIError({
            service: "Nexi",
            operation,
            message: "Nexi returned a malformed identifier.",
            cause,
          })
      )
    )
  );

const decodeNexiOrderId = decodeProviderIdentifier(
  NexiOrderIdSchema,
  "NexiService.decodeOrderId"
);
const decodeNexiOperationId = decodeProviderIdentifier(
  NexiOperationIdSchema,
  "NexiService.decodeOperationId"
);

const isRetryableNexiError = (error: ExternalAPIError | NetworkError) =>
  Match.value(error).pipe(
    Match.tag("NetworkError", () => true),
    Match.tag("ExternalAPIError", (apiError) =>
      Boolean(apiError.statusCode && apiError.statusCode >= 500)
    ),
    Match.orElse(() => false)
  );

const retryTransientNexiFailure =
  nexiRetryPolicy.retryWhile(isRetryableNexiError);

/** Throttling passes too, once Nexi's requested wait is over. */
const retryPatiently = nexiPatientRetryPolicy.retryWhileHonoringDelay<
  ExternalAPIError | NetworkError
>(
  (error) =>
    isRetryableNexiError(error) ||
    (error._tag === "ExternalAPIError" && error.statusCode === 429),
  {
    requestedDelay: (error) =>
      error._tag === "ExternalAPIError" ? error.retryAfter : undefined,
    maxRequestedDelay: nexiPatientLookupMaxRequestedDelay,
  }
);

const getPaymentOutcomeLogAnnotations = (input: VerifyPaymentOutcomeInput) => ({
  orderId: input.orderId,
  correlationId: input.correlationId,
  amount: input.amount,
  currency: input.currency,
});

/**
 * The customer Nexi binds the order to. A card contract belongs to
 * the customer the caller lists contracts by, over the cardholder profile.
 */
const getHostedPaymentCustomerId = (input: CreateHostedPaymentPageInput) =>
  input.contract?.customerReference ??
  input.scheduledContractEnrollment?.customerReference ??
  input.customer?.id;

const getHostedPaymentRecurrence = (
  input: CreateHostedPaymentPageInput,
  contractFrequency: string | undefined
) => {
  if (input.contract) {
    return {
      action: input.contract.action,
      contractId: input.contract.contractId,
      contractType: input.contract.contractType,
    };
  }
  if (input.scheduledContractEnrollment) {
    return {
      action: "CONTRACT_CREATION" as const,
      contractId: input.scheduledContractEnrollment.contractId,
      contractType: "MIT_SCHEDULED" as const,
      contractFrequency,
      ...(input.scheduledContractEnrollment.contractExpiryDate && {
        contractExpiryDate:
          input.scheduledContractEnrollment.contractExpiryDate,
      }),
    };
  }
  return undefined;
};

const invalidHostedPaymentContractFlow = (message: string) =>
  new ExternalAPIError({
    service: "Nexi",
    operation: "Create hosted payment page",
    message,
  });

const getHostedPaymentPageLogAnnotations = (
  input: CreateHostedPaymentPageInput
) => ({
  orderId: input.orderId,
  correlationId: input.correlationId,
  amount: input.amount,
  currency: input.currency,
  locale: input.locale,
  hasCustomerId: Boolean(getHostedPaymentCustomerId(input)),
  hasCustomerEmail: Boolean(input.customer?.email),
  hasCustomerPhone: Boolean(input.customer?.mobilePhone),
  hasContractEnrollment: Boolean(input.contract),
  hasScheduledContractEnrollment: Boolean(input.scheduledContractEnrollment),
});

const makeNexiService = Effect.gen(function* () {
  const nexiClient = yield* NexiGeneratedClient;
  const { apiTimeout } = yield* NexiRuntimeConfig;
  const patientLookupDeadline = getNexiPatientLookupDeadline(apiTimeout);

  const createHostedPaymentPage = Effect.fn("createHostedPaymentPage")(
    function* (input: CreateHostedPaymentPageInput) {
      yield* Effect.annotateLogsScoped(
        getHostedPaymentPageLogAnnotations(input)
      );

      const contractFlowCount = [
        input.contract,
        input.scheduledContractEnrollment,
      ].filter(Boolean).length;
      if (contractFlowCount > 1) {
        return yield* invalidHostedPaymentContractFlow(
          "Select only one Nexi contract enrollment flow."
        );
      }

      if (
        input.scheduledContractEnrollment?.purpose === "initial" &&
        !/^[1-9][0-9]*$/.test(input.amount)
      ) {
        return yield* invalidHostedPaymentContractFlow(
          "Initial scheduled contract enrollment requires a paid hosted payment."
        );
      }

      if (
        input.scheduledContractEnrollment?.purpose === "replacement" &&
        input.amount !== "0"
      ) {
        return yield* invalidHostedPaymentContractFlow(
          "Scheduled contract replacement requires a zero-amount verification."
        );
      }

      const contractFrequency = input.scheduledContractEnrollment
        ? yield* Schema.decodeEffect(NexiContractFrequencyDaysSchema)(
            input.scheduledContractEnrollment.contractFrequencyDays
          ).pipe(
            Effect.map(String),
            Effect.mapError((cause) =>
              invalidHostedPaymentContractFlow(
                `Scheduled contract frequency is invalid: ${String(cause)}`
              )
            )
          )
        : undefined;
      const customerId = getHostedPaymentCustomerId(input);
      const recurrence = getHostedPaymentRecurrence(input, contractFrequency);
      const request: CreateHostedPaymentPageRequest = {
        order: {
          orderId: input.orderId,
          amount: input.amount,
          currency: input.currency,
          ...(customerId && { customerId }),
          ...(input.customer && {
            customerInfo: {
              cardHolderName: input.customer.name,
              cardHolderEmail: input.customer.email,
              ...(input.customer.mobilePhone && {
                mobilePhoneCountryCode:
                  input.customer.mobilePhone.countryCallingCode,
                mobilePhone: input.customer.mobilePhone.nationalNumber,
              }),
            },
          }),
        },
        paymentSession: {
          amount: input.amount,
          language: toHostedPageLanguage(
            getLocaleDefinition(input.locale).nexiLanguage
          ),
          resultUrl: input.resultUrl,
          cancelUrl: input.cancelUrl,
          notificationUrl: input.notificationUrl,
          paymentService: DEFAULT_PAYMENT_SERVICE,
          captureType: DEFAULT_CAPTURE_TYPE,
          actionType:
            input.contract?.action === "CONTRACT_CREATION" ||
            input.scheduledContractEnrollment?.purpose === "replacement"
              ? CONTRACT_ENROLLMENT_ACTION_TYPE
              : DEFAULT_ACTION_TYPE,
          ...(recurrence && { recurrence }),
        },
      };

      yield* Effect.logInfo("Nexi hosted payment page request started");

      // Never retried: Nexi documents no idempotency key for POST
      // /orders/hpp, and a timeout or 5xx can follow a committed creation.
      // The caller keeps such an attempt unresolved until reconciliation.
      const response = yield* nexiClient
        .createHostedPaymentPage({
          correlationId: input.correlationId,
          payload: request,
        })
        .pipe(
          Effect.tapError((error) =>
            Effect.logError("Nexi hosted payment page request failed", {
              error,
            })
          )
        );

      yield* Effect.annotateLogsScoped({
        providerOrderId: response.orderId ?? input.orderId,
      });

      const orderId = response.orderId
        ? yield* decodeNexiOrderId(response.orderId)
        : input.orderId;
      const result = {
        orderId,
        hostedPage: response.hostedPage,
        securityToken: response.securityToken,
      };

      yield* Effect.logInfo("Nexi hosted payment page request completed");

      return result;
    },
    (effect, input) =>
      effect.pipe(
        Effect.annotateLogs(getHostedPaymentPageLogAnnotations(input)),
        Effect.scoped
      )
  );

  const createMerchantInitiatedPayment = Effect.fn(
    "createMerchantInitiatedPayment"
  )(
    function* (input: CreateMerchantInitiatedPaymentInput) {
      yield* Effect.annotateLogsScoped({
        correlationId: input.correlationId,
        orderId: input.orderId,
      });

      const amount = yield* Schema.decodeEffect(NexiAmountSchema)(
        input.amount
      ).pipe(
        Effect.mapError(
          (cause) =>
            new ExternalAPIError({
              service: "Nexi",
              operation: "Create merchant-initiated payment",
              message: "Merchant-initiated payment amount is invalid.",
              cause,
            })
        )
      );

      const payload: CreateMerchantInitiatedPaymentRequest = {
        contractId: input.contractId,
        order: {
          orderId: input.orderId,
          amount: amount.amount,
          currency: amount.currency,
          ...(input.customerReference && {
            customerId: input.customerReference,
          }),
          ...(input.customField && { customField: input.customField }),
        },
        captureType: DEFAULT_CAPTURE_TYPE,
      };

      // Nexi documents neither an idempotency key nor a safe POST retry.
      // A 201 may have no body, and a 200 operation may still be PENDING.
      // Callers reconcile this order through getOrder before fulfillment or
      // sending another MIT request for it.
      const response = yield* nexiClient.createMerchantInitiatedPayment({
        correlationId: input.correlationId,
        payload,
      });
      const reportedOrderId = response?.orderId;
      if (reportedOrderId && reportedOrderId !== input.orderId) {
        return yield* new ExternalAPIError({
          service: "Nexi",
          operation: "Create merchant-initiated payment",
          message: "Nexi returned a different order identifier.",
        });
      }
      const operation = response?.operation
        ? yield* toNexiOperation(response.operation, input.orderId)
        : undefined;
      if (operation?.orderId && operation.orderId !== input.orderId) {
        return yield* new ExternalAPIError({
          service: "Nexi",
          operation: "Create merchant-initiated payment",
          message: "Nexi returned an operation for a different order.",
        });
      }

      yield* Effect.logInfo("Nexi merchant-initiated payment submitted");
      return {
        status: "submitted" as const,
        orderId: input.orderId,
        ...(operation && { operation }),
      };
    },
    (effect, input) =>
      effect.pipe(
        Effect.annotateLogs({
          correlationId: input.correlationId,
          orderId: input.orderId,
        }),
        Effect.scoped
      )
  );

  /** The order lookup, retried, and bounded by the input's deadline if any. */
  const lookupPaymentOrder = (input: VerifyPaymentOutcomeInput) => {
    const lookup = nexiClient
      .getOrder({
        correlationId: input.correlationId,
        orderId: input.orderId,
      })
      .pipe(input.patient ? retryPatiently : retryTransientNexiFailure);
    const deadline =
      input.deadline ?? (input.patient ? patientLookupDeadline : undefined);
    if (deadline === undefined) return lookup;

    return lookup.pipe(
      Effect.timeoutOrElse({
        duration: deadline,
        orElse: () =>
          Effect.fail(
            new NetworkError({
              message: "Nexi order lookup exceeded its deadline",
            })
          ),
      })
    );
  };

  const verifyPaymentOutcome = Effect.fn("verifyPaymentOutcome")(
    function* (input: VerifyPaymentOutcomeInput) {
      yield* Effect.logInfo("Nexi order lookup started");

      const order = yield* lookupPaymentOrder(input).pipe(
        Effect.tapError((error) =>
          Effect.logError("Nexi order lookup failed", { error })
        )
      );

      yield* Effect.logDebug(
        "Nexi order lookup result",
        describeOrderLookup(order)
      );

      const operations = order.operations ?? [];
      const paymentOperations = selectPaymentOperations(operations);
      const evidence = getProviderPaymentEvidence(order, paymentOperations);
      const resolvedProviderOrderId = yield* decodeOptionalOrderId(
        evidence.orderId,
        input.orderId
      );
      const resolvedProviderOperationId = yield* decodeOptionalOperationId(
        evidence.operationId
      );

      yield* Effect.logDebug(
        "Nexi selected payment operations",
        describePaymentOperations(paymentOperations)
      );

      const mismatches = getPaymentMismatches(input, evidence);
      const money = summarizeKeptNexiMoney(
        operations.map((operation) => ({
          operationType: operation.operationType,
          operationResult: operation.operationResult,
          amount: getOperationAmount(operation)?.amount,
        })),
        input.amount
      );
      const status = resolvePaymentOutcomeStatus({
        mismatches,
        money,
        paymentOperations,
        providerStatus: evidence.status,
      });

      yield* Effect.logDebug("Nexi payment outcome status resolved", {
        mismatches,
        providerStatus: evidence.status,
        status,
      });

      const result = {
        status,
        provider: toProviderPaymentFacts({
          order,
          operations,
          money,
          paymentOperations,
          evidence,
          orderId: resolvedProviderOrderId,
          operationId: resolvedProviderOperationId,
        }),
        mismatches,
      };

      yield* Effect.annotateLogsScoped({ result });
      yield* Effect.logInfo("Nexi payment outcome verification completed");

      return result;
    },
    (effect, input) =>
      effect.pipe(
        Effect.annotateLogs(getPaymentOutcomeLogAnnotations(input)),
        Effect.scoped
      )
  );

  const getOrder = Effect.fn("NexiService.getOrder")(
    function* (input: GetNexiOrderInput) {
      yield* Effect.logInfo("Nexi order details lookup started", {
        orderId: input.orderId,
      });
      const response = yield* nexiClient
        .getOrder(input)
        .pipe(retryTransientNexiFailure);
      const reportedOrderId = yield* decodeOptionalOrderId(
        getProviderOrderId(response),
        undefined
      );
      const orderId = reportedOrderId ?? input.orderId;
      const status: Omit<OrderStatus, "order"> = response.orderStatus ?? {};
      const order = response.orderStatus?.order;
      const amount = response.amount ?? order;
      const amountMatchesOrder =
        order === undefined ||
        (amount?.amount === order.amount &&
          amount?.currency === order.currency);
      const operations = yield* Effect.forEach(
        response.operations ?? [],
        (operation) => toNexiOperation(operation, orderId)
      );
      const result: NexiOrder = {
        orderId,
        ...toNexiAmountFields(amount),
        ...toNexiOrderProgress(status),
        operations,
        ...(response.operations !== undefined &&
          reportedOrderId !== undefined &&
          (response.orderId === undefined || response.orderId === orderId) &&
          amountMatchesOrder && {
            reportedStatus: {
              orderId: reportedOrderId,
              authorizedAmount: status.authorizedAmount,
              capturedAmount: status.capturedAmount,
              lastOperationTime: status.lastOperationTime,
              lastOperationType: status.lastOperationType,
            },
          }),
      };
      yield* Effect.logInfo("Nexi order details lookup completed", {
        operationCount: operations.length,
        orderId,
      });
      return result;
    },
    (effect, input) =>
      effect.pipe(
        Effect.annotateLogs({
          correlationId: input.correlationId,
          orderId: input.orderId,
        })
      )
  );

  const listOrders = Effect.fn("NexiService.listOrders")(
    function* (input: ListNexiOrdersInput) {
      const response = yield* nexiClient
        .listOrders(input)
        .pipe(retryTransientNexiFailure);
      return yield* Effect.forEach(response.orders ?? [], toNexiOrderStatus);
    },
    (effect, input) =>
      effect.pipe(Effect.annotateLogs({ correlationId: input.correlationId }))
  );

  const getOperation = Effect.fn("NexiService.getOperation")(
    function* (input: GetNexiOperationInput) {
      const response = yield* nexiClient
        .getOperation(input)
        .pipe(retryTransientNexiFailure);
      return yield* toNexiOperation(response);
    },
    (effect, input) =>
      effect.pipe(
        Effect.annotateLogs({
          correlationId: input.correlationId,
          operationId: input.operationId,
        })
      )
  );

  const listOperations = Effect.fn("NexiService.listOperations")(
    function* (input: ListNexiOperationsInput) {
      const response = yield* nexiClient
        .listOperations(input)
        .pipe(retryTransientNexiFailure);
      return yield* Effect.forEach(response.operations ?? [], (operation) =>
        toNexiOperation(operation)
      );
    },
    (effect, input) =>
      effect.pipe(Effect.annotateLogs({ correlationId: input.correlationId }))
  );

  /**
   * The customer's saved cards. Entries of other payment methods are
   * dropped. A card entry without a valid contract, or an entry without a
   * payment method, is skipped with a warning so the rest stay usable. Nexi
   * omits the list when the customer has none.
   */
  const listCustomerContracts = Effect.fn("NexiService.listCustomerContracts")(
    function* (input: ListNexiCustomerContractsInput) {
      const response = yield* nexiClient
        .listCustomerContracts(input)
        .pipe(retryTransientNexiFailure);
      const contracts: NexiCardContract[] = [];
      let malformedEntryCount = 0;
      for (const entry of response.contracts ?? []) {
        const paymentMethod = entry.paymentMethod?.trim();
        if (paymentMethod && paymentMethod !== CARD_PAYMENT_METHOD) continue;
        const contract = paymentMethod ? toNexiCardContract(entry) : undefined;
        if (contract) contracts.push(contract);
        else malformedEntryCount += 1;
      }
      if (malformedEntryCount > 0) {
        yield* Effect.logWarning(
          "Nexi returned malformed card contract entries",
          { malformedEntryCount }
        );
      }
      return contracts;
    },
    (effect, input) =>
      effect.pipe(Effect.annotateLogs({ correlationId: input.correlationId }))
  );

  const deactivateContract = Effect.fn("NexiService.deactivateContract")(
    function* (input: DeactivateNexiContractInput) {
      // A deliberate exception to retrying only keyed writes: Nexi documents
      // no idempotency key here, but a repeated deactivation leaves the
      // contract deactivated. Nexi does not document its answer for an
      // already deactivated contract, so a retry after a lost success may
      // still fail, e.g. with a 404. A failed deactivation is therefore
      // uncertain; the caller settles it by listing the customer's contracts.
      yield* nexiClient
        .deactivateContract(input)
        .pipe(retryTransientNexiFailure);
      yield* Effect.logInfo("Nexi contract deactivation completed");
    },
    (effect, input) =>
      effect.pipe(
        Effect.annotateLogs({
          correlationId: input.correlationId,
          contractId: input.contractId,
        })
      )
  );

  return {
    createHostedPaymentPage,
    createMerchantInitiatedPayment,
    deactivateContract,
    getOperation,
    getOrder,
    listCustomerContracts,
    listOperations,
    listOrders,
    verifyPaymentOutcome,
  };
});

export class NexiService extends Context.Service<
  NexiService,
  Effect.Success<typeof makeNexiService>
>()("NexiService") {
  static Default = Layer.effect(this, makeNexiService);

  static Live = this.Default.pipe(
    Layer.provide(NexiGeneratedClient.SingleDispatchPaymentWrites),
    Layer.provide(FetchHttpClient.layer)
  );
}

const isPaymentOperationType = (operationType: string | undefined) =>
  operationType === AUTHORIZATION_OPERATION_TYPE ||
  operationType === CAPTURE_OPERATION_TYPE;

const getOperationAmount = (
  operation:
    | {
        readonly amount?: {
          readonly amount?: string;
          readonly currency?: string;
        };
        readonly operationAmount?: string;
        readonly operationCurrency?: string;
      }
    | undefined
) => {
  if (!operation) return undefined;
  if (operation.amount) return operation.amount;
  if (!operation.operationAmount) return undefined;

  return {
    amount: operation.operationAmount,
    currency: operation.operationCurrency,
  };
};

/** The order ID Nexi reports, from its order status or the response. */
const getProviderOrderId = (order: OrderResponse) =>
  order.orderStatus?.order.orderId ?? order.orderId;

const decodeOptionalOrderId = <Fallback extends NexiOrderId | undefined>(
  orderId: string | undefined,
  fallbackOrderId: Fallback
) => (orderId ? decodeNexiOrderId(orderId) : Effect.succeed(fallbackOrderId));

const decodeOptionalOperationId = (operationId: string | undefined) =>
  operationId ? decodeNexiOperationId(operationId) : Effect.succeed(undefined);

const describeOrderLookup = (order: OrderResponse) => ({
  operationCount: order.operations?.length ?? 0,
  orderId: getProviderOrderId(order),
});

const isExecutedPaymentOperation = (operation: Operation) =>
  isPaymentOperationType(operation.operationType) &&
  operation.operationResult === EXECUTED_OPERATION_RESULT;

/**
 * The first executed payment operation, the failed one that ended the payment,
 * and whether any may hold money: a customer can try again on the same order
 * after a decline.
 */
const selectPaymentOperations = (operations: readonly Operation[]) => ({
  executedPaymentOperation: operations.find(isExecutedPaymentOperation),
  executedCapture: operations.find(
    (operation) =>
      operation.operationType === CAPTURE_OPERATION_TYPE &&
      isExecutedPaymentOperation(operation)
  ),
  mayHoldPayment: operations.some(mayHoldNexiPayment),
  failedOperation: findEndingNexiPaymentOperation(operations),
});

type PaymentOperations = ReturnType<typeof selectPaymentOperations>;

const describePaymentOperations = ({
  executedPaymentOperation,
  failedOperation,
}: PaymentOperations) => ({
  executedOperationId: executedPaymentOperation?.operationId,
  executedOperationResult: executedPaymentOperation?.operationResult,
  executedOperationType: executedPaymentOperation?.operationType,
  failedOperationId: failedOperation?.operationId,
  failedOperationResult: failedOperation?.operationResult,
  failedOperationType: failedOperation?.operationType,
});

/** The captured amount, else the executed payment's, else the order's. */
const getProviderPaymentAmount = (
  order: OrderResponse,
  { executedCapture, executedPaymentOperation }: PaymentOperations
) =>
  getOperationAmount(executedCapture ?? executedPaymentOperation) ??
  order.orderStatus?.order;

const getProviderSecurityToken = (
  order: OrderResponse,
  { executedPaymentOperation }: PaymentOperations
) => executedPaymentOperation?.securityToken ?? order.securityToken;

const getDecidingOperationId = ({
  executedPaymentOperation,
  failedOperation,
}: PaymentOperations) =>
  (executedPaymentOperation ?? failedOperation)?.operationId;

/** The executed or failed operation's result, else the last operation type. */
const getProviderPaymentStatus = (
  order: OrderResponse,
  { executedPaymentOperation, failedOperation }: PaymentOperations
) =>
  executedPaymentOperation?.operationResult ??
  failedOperation?.operationResult ??
  order.orderStatus?.lastOperationType;

/** What Nexi reports about the payment, before identifier decoding. */
const getProviderPaymentEvidence = (
  order: OrderResponse,
  paymentOperations: PaymentOperations
) => ({
  amount: getProviderPaymentAmount(order, paymentOperations),
  securityToken: getProviderSecurityToken(order, paymentOperations),
  orderId: getProviderOrderId(order),
  operationId: getDecidingOperationId(paymentOperations),
  status: getProviderPaymentStatus(order, paymentOperations),
});

type ProviderPaymentEvidence = ReturnType<typeof getProviderPaymentEvidence>;

/** The submitted payment facts Nexi's evidence contradicts, in check order. */
const getPaymentMismatches = (
  input: VerifyPaymentOutcomeInput,
  evidence: ProviderPaymentEvidence
) => {
  const mismatches: Array<PaymentVerificationResult["mismatches"][number]> = [];
  if (evidence.orderId !== input.orderId) mismatches.push("orderId");
  if (evidence.amount?.amount !== input.amount) mismatches.push("amount");
  if (evidence.amount?.currency !== input.currency) mismatches.push("currency");
  if (
    input.securityToken !== null &&
    evidence.securityToken &&
    evidence.securityToken !== input.securityToken
  )
    mismatches.push("securityToken");
  return mismatches;
};

/**
 * Any mismatch fails the payment; otherwise one whose money was captured and
 * kept succeeds, and one whose money all went back fails. A failed operation
 * or failure status fails it, unless another operation may hold money.
 * Anything else is pending, a payment that was refunded in part included.
 */
const resolvePaymentOutcomeStatus = ({
  mismatches,
  money,
  paymentOperations: { failedOperation, mayHoldPayment },
  providerStatus,
}: {
  readonly mismatches: PaymentVerificationResult["mismatches"];
  readonly money: NexiPaymentMoney;
  readonly paymentOperations: PaymentOperations;
  readonly providerStatus: string | undefined;
}): PaymentOutcomeStatus => {
  if (mismatches.length > 0) return "failure";
  if (money === "kept") return "success";
  if (money === "returned") return "failure";
  if (money === "partly_returned" || mayHoldPayment) return "pending";
  if (failedOperation || isNexiFailureResult(providerStatus)) return "failure";
  return "pending";
};

const toProviderPaymentFacts = ({
  order,
  operations,
  money,
  paymentOperations,
  evidence,
  orderId,
  operationId,
}: {
  readonly order: OrderResponse;
  readonly operations: readonly Operation[];
  readonly money: NexiPaymentMoney;
  readonly paymentOperations: PaymentOperations;
  readonly evidence: ProviderPaymentEvidence;
  readonly orderId: NexiOrderId;
  readonly operationId: NexiOperation["operationId"];
}) => ({
  orderId,
  operationId,
  operationCount: operations.length,
  operationsHoldNoMoney: operations.every(isMoneylessNexiPaymentOperation),
  money,
  amount: evidence.amount?.amount,
  currency: evidence.amount?.currency,
  authorizedAmount: order.orderStatus?.authorizedAmount,
  capturedAmount: order.orderStatus?.capturedAmount,
  orderStatus: evidence.status,
  captureExecuted: Boolean(paymentOperations.executedPaymentOperation),
});

/** The amount and currency Nexi reported, omitting the absent ones. */
const toNexiAmountFields = (
  amount:
    | { readonly amount?: string; readonly currency?: string | undefined }
    | undefined
) => ({
  ...(amount?.amount && { amount: amount.amount }),
  ...(amount?.currency && { currency: amount.currency }),
});

/** The order's authorized and captured amounts and its last operation. */
const toNexiOrderProgress = (status: Omit<OrderStatus, "order">) => ({
  ...(status.authorizedAmount && {
    authorizedAmount: status.authorizedAmount,
  }),
  ...(status.capturedAmount && {
    capturedAmount: status.capturedAmount,
  }),
  ...(status.lastOperationTime && {
    lastOperationTime: normalizeNexiTimestamp(status.lastOperationTime),
  }),
  ...(status.lastOperationType && {
    lastOperationType: status.lastOperationType,
  }),
});

/** The operation's channel, type, result, and normalized time. */
const toNexiOperationDetails = (operation: Operation) => ({
  ...(operation.channel && { channel: operation.channel }),
  ...(operation.operationType && {
    operationType: operation.operationType,
  }),
  ...(operation.operationResult && {
    operationResult: operation.operationResult,
  }),
  ...(operation.operationTime && {
    operationTime: normalizeNexiTimestamp(operation.operationTime),
  }),
});

const decodeOperationReferences = Effect.fnUntraced(function* (
  operation: Operation,
  fallbackOrderId: NexiOrderId | undefined
) {
  const orderId = yield* decodeOptionalOrderId(
    operation.orderId,
    fallbackOrderId
  );
  const operationId = yield* decodeOptionalOperationId(operation.operationId);
  const cancelledOperationId = yield* decodeOptionalOperationId(
    operation.cancelledOperationId
  );
  return { orderId, operationId, cancelledOperationId };
});

const toNexiOperation = (
  operation: Operation,
  fallbackOrderId?: NexiOrder["orderId"]
) =>
  decodeOperationReferences(operation, fallbackOrderId).pipe(
    Effect.map(
      ({ orderId, operationId, cancelledOperationId }) =>
        ({
          ...(orderId && { orderId }),
          ...(operationId && { operationId }),
          ...toNexiOperationDetails(operation),
          ...toNexiAmountFields(getOperationAmount(operation)),
          ...(cancelledOperationId && { cancelledOperationId }),
        }) satisfies NexiOperation
    )
  );

const toNexiOrderStatus = (status: OrderStatus) =>
  decodeNexiOrderId(status.order.orderId).pipe(
    Effect.map(
      (orderId): NexiOrder => ({
        orderId,
        amount: status.order.amount,
        currency: status.order.currency,
        ...toNexiOrderProgress(status),
        operations: [],
      })
    )
  );

// XPay read APIs can omit their documented offset and return Rome wall time.
const nexiLocalTimestampPattern =
  /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/;

const normalizeNexiTimestamp = (value: string) => {
  if (!nexiLocalTimestampPattern.test(value)) return value;

  return Option.match(
    DateTime.makeZoned(value.replace(" ", "T"), {
      timeZone: "Europe/Rome",
      adjustForTimeZone: true,
    }),
    {
      onNone: () => value,
      onSome: DateTime.formatIso,
    }
  );
};
