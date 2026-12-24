import { NexiRuntimeConfig, NexiService } from "@deskohub/nexi";
import { Layer } from "effect";
import { FetchHttpClient } from "effect/http";

interface NexiOperationAnswer {
  readonly operationType?: string;
  readonly operationResult?: string;
  readonly operationAmount?: string;
  readonly operationTime?: string;
}

/** What Nexi reports of an order: its operations, and any totals beside them. */
export interface NexiOrderAnswer {
  /** Nexi answers every request with 503. */
  readonly unavailable?: boolean;
  readonly operations: readonly NexiOperationAnswer[];
  readonly totals?: {
    readonly authorizedAmount?: string;
    readonly capturedAmount?: string;
  };
}

/** The amount every order these answers describe was created with. */
const orderAmount = "35000";

const authorized = {
  operationType: "AUTHORIZATION",
  operationResult: "AUTHORIZED",
};
const captured = { operationType: "CAPTURE", operationResult: "EXECUTED" };

/**
 * Every way the money of a card payment can stand, as Nexi reports it. Nexi
 * keeps a refunded payment's capture `EXECUTED` and adds the refund beside it.
 */
export const nexiMoneyAnswers = {
  declined: {
    operations: [{ ...authorized, operationResult: "DECLINED" }],
  },
  "cancelled by the customer": {
    operations: [{ ...authorized, operationResult: "CANCELED" }],
  },
  "declined, then cancelled by the customer": {
    operations: [
      {
        ...authorized,
        operationResult: "DECLINED",
        operationTime: "2026-08-06 10:00:00.000",
      },
      {
        ...authorized,
        operationResult: "CANCELED",
        operationTime: "2026-08-06 10:01:00.000",
      },
    ],
  },
  "without operations": { operations: [] },
  "of an unknown result": {
    operations: [{ ...authorized, operationResult: "SOMETHING_NEW" }],
  },
  "of an unknown type": {
    operations: [
      { operationType: "SOMETHING_NEW", operationResult: "EXECUTED" },
    ],
  },
  authorized: { operations: [authorized] },
  captured: { operations: [authorized, captured] },
  "partly captured": {
    operations: [authorized, { ...captured, operationAmount: "30000" }],
  },
  voided: {
    operations: [
      authorized,
      { operationType: "VOID", operationResult: "VOIDED" },
    ],
  },
  "voided after capture": {
    operations: [
      authorized,
      captured,
      { operationType: "VOID", operationResult: "VOIDED" },
    ],
  },
  refunded: {
    operations: [
      authorized,
      captured,
      { operationType: "REFUND", operationResult: "EXECUTED" },
    ],
  },
  "refunded before settlement": {
    operations: [
      authorized,
      captured,
      { operationType: "REFUND", operationResult: "VOIDED" },
    ],
  },
  "with a refund pending": {
    operations: [
      authorized,
      captured,
      { operationType: "REFUND", operationResult: "PENDING" },
    ],
  },
  "refunded by an unknown amount": {
    operations: [authorized, { ...captured, operationResult: "REFUNDED" }],
  },
  "partly refunded": {
    operations: [
      authorized,
      captured,
      {
        operationType: "REFUND",
        operationResult: "EXECUTED",
        operationAmount: "5000",
      },
    ],
  },
  "wrong amount": {
    operations: [{ ...captured, operationAmount: "40000" }],
  },
  "wrong amount, refunded": {
    operations: [
      { ...captured, operationAmount: "40000" },
      {
        operationType: "REFUND",
        operationResult: "EXECUTED",
        operationAmount: "40000",
      },
    ],
  },
} as const satisfies Record<string, NexiOrderAnswer>;

export type NexiMoneyAnswer = keyof typeof nexiMoneyAnswers;

/** Nexi answering order lookups; the test environment pays in EUR. */
export const nexiAnswering = (
  answerFor: (providerOrderId: string) => NexiOrderAnswer
) =>
  NexiService.Live.pipe(
    Layer.provide(
      Layer.merge(
        Layer.succeed(NexiRuntimeConfig, {
          baseUrl: "https://nexi.example.test",
          apiKey: "synthetic-api-key",
          apiTimeout: 1000,
        }),
        Layer.succeed(
          FetchHttpClient.Fetch,
          Object.assign(
            async (request: RequestInfo | URL) => {
              const url = request instanceof Request ? request.url : request;
              const orderId = new URL(url).pathname.split("/").at(-1) ?? "";
              const { operations, totals, unavailable } = answerFor(orderId);
              if (unavailable) return Response.json({}, { status: 503 });
              return Response.json({
                orderStatus: {
                  ...totals,
                  lastOperationType: operations.at(-1)?.operationType,
                  order: { orderId, amount: orderAmount, currency: "EUR" },
                },
                operations: operations.map((operation, index) => ({
                  operationId: `operation-${index}`,
                  operationAmount: orderAmount,
                  operationCurrency: "EUR",
                  ...operation,
                })),
              });
            },
            { preconnect: globalThis.fetch.preconnect }
          )
        )
      )
    )
  );
