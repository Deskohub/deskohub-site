import { readRetryAfter } from "@deskohub/provider-request/retry-after";
import { NodeHttpClient } from "@effect/platform-node";
import {
  Context,
  Duration,
  Effect,
  Layer,
  Match,
  Option,
  Predicate,
  Schema,
} from "effect";
import {
  HttpClient,
  type HttpClientError,
  HttpClientRequest,
} from "effect/http";
import { NexiRuntimeConfig, type NexiRuntimeConfigObj } from "../config";
import { ExternalAPIError, NetworkError } from "../errors";
import {
  type CreateHostedPaymentPageRequest,
  type CreateHostedPaymentPageResponse,
  type CreateMerchantInitiatedPaymentRequest,
  type CreateMerchantInitiatedPaymentResponse,
  type CustomerContractsResponse,
  ErrorResponse,
  make,
  type NexiClient,
  type Operation,
  type OperationListResponse,
  type OrderListResponse,
  type OrderResponse,
} from "../generated/effect.gen";
import type {
  DeactivateNexiContractInput,
  ListNexiCustomerContractsInput,
  NexiCorrelationId,
  NexiOperationId,
  NexiOrderId,
} from "../types";
import { nexiRejectionReason } from "./rejection-reason";
import { getNexiRequestPolicy } from "./request-policy";

const NEXI_API_PATH = "/api/phoenix-0.0/psp/api/v1";

export const makeNexiClient = ({
  config,
  headers,
  httpClient,
}: {
  config: NexiRuntimeConfigObj;
  headers?: Record<string, string>;
  httpClient: HttpClient.HttpClient;
}): NexiClient => {
  const baseUrl = new URL(NEXI_API_PATH, config.baseUrl).toString();
  return make(httpClient, {
    transformClient: (client) =>
      Effect.succeed(
        client.pipe(
          HttpClient.mapRequestInput((request) =>
            request.pipe(
              HttpClientRequest.prependUrl(baseUrl),
              HttpClientRequest.setHeaders({
                "X-API-KEY": config.apiKey,
                ...headers,
              })
            )
          )
        )
      ),
  });
};

interface INexiGeneratedClient {
  readonly createHostedPaymentPage: (input: {
    readonly correlationId: NexiCorrelationId;
    readonly payload: CreateHostedPaymentPageRequest;
  }) => Effect.Effect<
    CreateHostedPaymentPageResponse,
    ExternalAPIError | NetworkError
  >;
  readonly createMerchantInitiatedPayment: (input: {
    readonly correlationId: NexiCorrelationId;
    readonly payload: CreateMerchantInitiatedPaymentRequest;
  }) => Effect.Effect<
    // biome-ignore lint/suspicious/noConfusingVoidType: Nexi documents 201 as a successful response without a body.
    CreateMerchantInitiatedPaymentResponse | void,
    ExternalAPIError | NetworkError
  >;
  readonly getOrder: (input: {
    readonly correlationId: NexiCorrelationId;
    readonly orderId: NexiOrderId;
  }) => Effect.Effect<OrderResponse, ExternalAPIError | NetworkError>;
  readonly listOrders: (input: {
    readonly correlationId: NexiCorrelationId;
    readonly fromTime?: string;
    readonly toTime?: string;
    readonly maxRecords?: number;
  }) => Effect.Effect<OrderListResponse, ExternalAPIError | NetworkError>;
  readonly getOperation: (input: {
    readonly correlationId: NexiCorrelationId;
    readonly operationId: NexiOperationId;
  }) => Effect.Effect<Operation, ExternalAPIError | NetworkError>;
  readonly listOperations: (input: {
    readonly correlationId: NexiCorrelationId;
    readonly fromTime?: string;
    readonly toTime?: string;
    readonly maxRecords?: number;
    readonly channel?: string;
    readonly operationType?: string;
  }) => Effect.Effect<OperationListResponse, ExternalAPIError | NetworkError>;
  readonly listCustomerContracts: (
    input: ListNexiCustomerContractsInput
  ) => Effect.Effect<
    CustomerContractsResponse,
    ExternalAPIError | NetworkError
  >;
  readonly deactivateContract: (
    input: DeactivateNexiContractInput
  ) => Effect.Effect<void, ExternalAPIError | NetworkError>;
}

/** A failure the generated Nexi client raises for any operation. */
type NexiClientFailure = HttpClientError.HttpClientError | Schema.SchemaError;

/** What one failed try may log: never the body or a message. */
const describeFailedTry = Match.type<ExternalAPIError | NetworkError>().pipe(
  Match.tagsExhaustive({
    ExternalAPIError: ({
      statusCode,
      errorCode,
      unrecognizedErrorCode,
      retryAfter,
    }) => ({
      statusCode,
      errorCode,
      unrecognizedErrorCode,
      retryAfterSeconds: retryAfter && Duration.toSeconds(retryAfter),
    }),
    NetworkError: ({ timedOut }) => ({ timedOut: timedOut ?? false }),
  })
);

const makeNexiGeneratedClient = Effect.fnUntraced(function* (
  singleDispatchClient?: HttpClient.HttpClient
) {
  const config = yield* NexiRuntimeConfig;
  const httpClient = yield* HttpClient.HttpClient;

  const clientFor = (correlationId: NexiCorrelationId, client = httpClient) =>
    makeNexiClient({
      config,
      httpClient: client,
      headers: { "Correlation-Id": correlationId },
    });

  const boundAttempt = getNexiRequestPolicy(config.apiTimeout).attempt(
    () =>
      new NetworkError({
        message: "Failed to connect to Nexi",
        timedOut: true,
      })
  );

  const runNexiRequest = <A>(
    effect: Effect.Effect<A, NexiClientFailure>,
    operation: string,
    singleDispatch = false
  ) =>
    effect.pipe(
      Effect.catch(
        Effect.fnUntraced(function* (failure) {
          const response =
            failure._tag === "HttpClientError" ? failure.response : undefined;
          return yield* mapNexiClientError(
            failure,
            operation,
            singleDispatch,
            response && (yield* readRetryAfter(response))
          );
        })
      ),
      boundAttempt,
      Effect.tapError((error) =>
        Effect.logWarning("Nexi request try failed", {
          operation,
          ...describeFailedTry(error),
        })
      )
    );

  return {
    createHostedPaymentPage: ({ correlationId, payload }) =>
      runNexiRequest(
        clientFor(correlationId, singleDispatchClient).createHostedPaymentPage({
          payload,
        }),
        "Create hosted payment page",
        singleDispatchClient !== undefined
      ),
    createMerchantInitiatedPayment: ({ correlationId, payload }) =>
      runNexiRequest(
        clientFor(
          correlationId,
          singleDispatchClient
        ).createMerchantInitiatedPayment({ payload }),
        "Create merchant-initiated payment",
        singleDispatchClient !== undefined
      ),
    getOrder: ({ correlationId, orderId }) =>
      runNexiRequest(
        clientFor(correlationId).getOrder(orderId, undefined),
        "Get order"
      ),
    listOrders: ({ correlationId, ...options }) =>
      runNexiRequest(
        clientFor(correlationId).listOrders({ params: options }),
        "List orders"
      ),
    getOperation: ({ correlationId, operationId }) =>
      runNexiRequest(
        clientFor(correlationId).getOperation(operationId, undefined),
        "Get operation"
      ),
    listOperations: ({ correlationId, ...options }) =>
      runNexiRequest(
        clientFor(correlationId).listOperations({ params: options }),
        "List operations"
      ),
    listCustomerContracts: ({ correlationId, customerId }) =>
      runNexiRequest(
        clientFor(correlationId).listCustomerContracts(customerId, undefined),
        "List customer contracts"
      ),
    deactivateContract: ({ correlationId, contractId }) =>
      runNexiRequest(
        clientFor(correlationId).deactivateContract(contractId, undefined),
        "Deactivate contract"
      ),
  } satisfies INexiGeneratedClient;
});

export class NexiGeneratedClient extends Context.Service<
  NexiGeneratedClient,
  INexiGeneratedClient
>()("NexiGeneratedClient") {
  static Default = Layer.effect(this, makeNexiGeneratedClient());

  // Fetch can transparently replay a POST after a 421 response. Use one
  // node:http dispatch for payment writes so errors describe the first send.
  static SingleDispatchPaymentWrites = Layer.effect(
    this,
    Effect.flatMap(NodeHttpClient.makeNodeHttp, makeNexiGeneratedClient)
  ).pipe(Layer.provide(NodeHttpClient.layerAgent));
}

export const mapNexiClientError = (
  error: NexiClientFailure,
  operation: string,
  singleDispatch = false,
  retryAfter?: Duration.Duration
): ExternalAPIError | NetworkError =>
  error._tag === "SchemaError"
    ? toInvalidResponseError(operation)
    : mapHttpClientError(error, operation, singleDispatch, retryAfter);

const connectionFailure = Schema.Union([
  Schema.Struct({
    syscall: Schema.Literal("connect"),
    code: Schema.Literals([
      "ECONNREFUSED",
      "ETIMEDOUT",
      "EHOSTUNREACH",
      "ENETUNREACH",
    ]),
  }),
  Schema.Struct({
    syscall: Schema.Literal("getaddrinfo"),
    code: Schema.Literals(["ENOTFOUND", "EAI_AGAIN"]),
  }),
  Schema.Struct({ code: Schema.Literal("UND_ERR_CONNECT_TIMEOUT") }),
]);

const isConnectionEstablishmentFailure = Schema.is(
  Schema.Union([
    connectionFailure,
    Schema.Struct({
      errors: Schema.Array(connectionFailure).check(Schema.isMinLength(1)),
    }),
  ])
);

const toInvalidResponseError = (operation: string) =>
  new ExternalAPIError({
    service: "Nexi",
    operation,
    message: "Nexi returned an invalid response.",
  });

// A provider may echo customer data even in the code field. Only retain
// XPay payment-service codes and the gateway validation codes it returns.
const isNexiErrorCode = (code: string | undefined): code is string =>
  code !== undefined && /^(?:GW|PS)[0-9]{4}$/.test(code);

/**
 * Names a code outside Nexi's documented ones. A few letters followed by a few
 * digits can't be a customer's name, email or phone number, so only that form
 * is kept.
 */
const describeUnrecognizedCode = (code: string) =>
  /^[A-Z]{2,5}[-_]?[0-9]{2,5}$/.test(code) ? code : "unrecognized";

const classifyRejection = ({ errors = [], error, message }: ErrorResponse) => {
  const entry = errors.find(({ code }) => isNexiErrorCode(code));
  const errorCode = entry?.code ?? error;
  const reason =
    nexiRejectionReason((entry ?? errors[0])?.description) ??
    nexiRejectionReason(message);
  const unrecognizedCode = isNexiErrorCode(errorCode)
    ? undefined
    : (errors.find(({ code }) => code)?.code ?? error);
  return {
    ...(isNexiErrorCode(errorCode) && { errorCode }),
    ...(unrecognizedCode && {
      unrecognizedErrorCode: describeUnrecognizedCode(unrecognizedCode),
    }),
    ...(reason && { reason }),
  };
};

// Keep the full error for the caller. Logs redact its message and cause,
// so classify the rejection separately before that information is lost.
const providerResponseError = (
  error: HttpClientError.HttpClientError,
  operation: string,
  body: ErrorResponse,
  retryAfter: Duration.Duration | undefined
) =>
  new ExternalAPIError({
    service: "Nexi",
    operation,
    statusCode: error.response?.status ?? body.status,
    ...classifyRejection(body),
    ...(retryAfter && { retryAfter }),
    message: body.message ?? body.errors?.[0]?.description,
    cause: body.errors ?? body.error ?? error.reason.cause,
  });

/** Transport errors can occur before or after sending a request. */
const mapHttpClientError = (
  error: HttpClientError.HttpClientError,
  operation: string,
  singleDispatch: boolean,
  retryAfter: Duration.Duration | undefined
) => {
  const reason = error.reason;
  if (
    Predicate.isTagged(reason, "TransportError") ||
    Predicate.isTagged(reason, "InvalidUrlError")
  ) {
    return new NetworkError({
      message: "Failed to connect to Nexi",
      url: error.request.url,
      ...(singleDispatch &&
        Predicate.isTagged(reason, "TransportError") &&
        isConnectionEstablishmentFailure(reason.cause) && {
          requestNotSent: true as const,
        }),
      cause: error,
    });
  }

  const body = parseProviderError(
    "description" in reason ? reason.description : undefined
  );
  return providerResponseError(error, operation, body ?? {}, retryAfter);
};

const decodeProviderErrorBody = Schema.decodeOption(
  Schema.fromJsonString(ErrorResponse)
);

const parseProviderError = (
  description: string | undefined
): ErrorResponse | undefined =>
  description === undefined
    ? undefined
    : Option.getOrUndefined(decodeProviderErrorBody(description));
