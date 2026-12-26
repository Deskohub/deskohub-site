import { describe, expect, mock, test } from "bun:test";
import { createServer } from "node:http";
import { testEmailAddress } from "@deskohub/test-email";
import {
  Duration,
  Effect,
  Fiber,
  Layer,
  Logger,
  Predicate,
  References,
  Result,
  Schema,
} from "effect";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { NexiRuntimeConfig } from "../config";
import type { OrderResponse } from "../generated/effect.gen";
import {
  NexiContractFrequencyDaysSchema,
  NexiContractIdSchema,
  NexiCorrelationIdSchema,
  NexiCustomerReferenceSchema,
  NexiOperationIdSchema,
  NexiOrderIdSchema,
  type PaymentOutcomeStatus,
  type PaymentVerificationResult,
} from "../types";
import { NexiGeneratedClient } from "./api";
import { getNexiRequestWorstCaseDuration } from "./request-policy";
import { NexiService } from "./service";

const adaEmail = testEmailAddress("ada");
const mustNotLeakEmail = testEmailAddress("must-not-leak");

const config = {
  baseUrl: "https://nexi.example.test",
  apiKey: "api-key",
  apiTimeout: 1000,
};

const nexiOrderId = Schema.decodeUnknownSync(NexiOrderIdSchema);
const nexiOperationId = Schema.decodeUnknownSync(NexiOperationIdSchema);
const nexiCorrelationId = Schema.decodeUnknownSync(NexiCorrelationIdSchema);
const nexiCustomerReference = Schema.decodeUnknownSync(
  NexiCustomerReferenceSchema
);
const nexiContractId = Schema.decodeUnknownSync(NexiContractIdSchema);

const runWithService = <A, E>(
  effect: Effect.Effect<A, E, NexiService>,
  fetchMock: typeof globalThis.fetch
) => {
  const httpClientLayer = FetchHttpClient.layer.pipe(
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetchMock))
  );
  const serviceLayer = NexiService.Default.pipe(
    Layer.provide(NexiGeneratedClient.Default),
    Layer.provide(
      Layer.merge(Layer.succeed(NexiRuntimeConfig, config), httpClientLayer)
    )
  );
  return Effect.runPromise(effect.pipe(Effect.provide(serviceLayer)));
};

type FetchCall = [RequestInfo | URL, RequestInit?];

const mockFetch = (handler: (...call: FetchCall) => Promise<Response>) =>
  Object.assign(mock(handler), { preconnect: globalThis.fetch.preconnect });

const firstFetchCall = (fetchMock: ReturnType<typeof mockFetch>) => {
  const [call] = fetchMock.mock.calls;
  if (call === undefined) throw new Error("Expected a Nexi request.");
  return call;
};

const mockNexiFetch = (response: Response) =>
  mockFetch(async () => response.clone());

const getUrl = ([input]: FetchCall) =>
  input instanceof Request ? input.url : String(input);

const getMethod = ([input, init]: FetchCall) =>
  init?.method ?? (input instanceof Request ? input.method : "GET");

const getHeader = ([input, init]: FetchCall, name: string) =>
  new Headers(
    init?.headers ?? (input instanceof Request ? input.headers : {})
  ).get(name);

const readJsonBody = async ([input, init]: FetchCall) => {
  const body =
    init?.body ?? (input instanceof Request ? input.clone().body : null);
  return JSON.parse(await new Response(body).text());
};

const createHostedPageAgainst = (baseUrl: string) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const nexi = yield* NexiService;
      return yield* Effect.flip(
        nexi.createHostedPaymentPage({
          orderId: nexiOrderId("socket-test-order"),
          correlationId: nexiCorrelationId("socket-test-correlation"),
          amount: "5000",
          currency: "CZK",
          locale: "en-US",
          resultUrl: "https://example.test/result",
          cancelUrl: "https://example.test/cancel",
          notificationUrl: "https://example.test/webhook",
          customer: { name: "Synthetic customer" },
        })
      );
    }).pipe(
      Effect.provide(
        NexiService.Live.pipe(
          Layer.provide(
            Layer.succeed(NexiRuntimeConfig, { ...config, baseUrl })
          )
        )
      )
    )
  );

const createMerchantInitiatedPaymentAgainst = (baseUrl: string) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const nexi = yield* NexiService;
      return yield* Effect.flip(
        nexi.createMerchantInitiatedPayment({
          correlationId: nexiCorrelationId("mit-socket-test-correlation"),
          contractId: nexiContractId("scheduled-contract"),
          orderId: nexiOrderId("mit-socket-test-order"),
          amount: { amount: "349000", currency: "CZK" },
        })
      );
    }).pipe(
      Effect.provide(
        NexiService.Live.pipe(
          Layer.provide(
            Layer.succeed(NexiRuntimeConfig, { ...config, baseUrl })
          )
        )
      )
    )
  );

const tcpAddress = Schema.decodeUnknownSync(
  Schema.Struct({ port: Schema.Number })
);

describe("Nexi hosted payment single-dispatch transport", () => {
  test("recognizes connection refusal on localhost", async () => {
    const server = createServer();
    await new Promise<void>((ready) => server.listen(0, ready));
    const address = tcpAddress(server.address());
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(
      await createHostedPageAgainst(`http://localhost:${address.port}`)
    ).toMatchObject({
      _tag: "NetworkError",
      requestNotSent: true,
    });
  });

  test.each([302, 421, "reset"] as const)(
    "does not replay a dispatched POST after %s",
    async (outcome) => {
      let requests = 0;
      const server = createServer((request, response) => {
        requests++;
        request.resume();
        request.on("end", () => {
          if (outcome === "reset") {
            request.socket.destroy();
            return;
          }
          response.writeHead(outcome, {
            location: "http://127.0.0.1:1",
            connection: "close",
          });
          response.end();
        });
      });
      await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
      try {
        const address = tcpAddress(server.address());
        const error = await createHostedPageAgainst(
          `http://127.0.0.1:${address.port}`
        );
        expect(requests).toBe(1);
        if (outcome === "reset") {
          expect(error._tag).toBe("NetworkError");
          expect(error).not.toHaveProperty("requestNotSent");
        } else {
          expect(error).toMatchObject({
            _tag: "ExternalAPIError",
            statusCode: outcome,
          });
        }
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  );

  test.each([302, 421, "reset"] as const)(
    "does not replay a dispatched MIT payment after %s",
    async (outcome) => {
      let requests = 0;
      const server = createServer((request, response) => {
        requests++;
        request.resume();
        request.on("end", () => {
          if (outcome === "reset") {
            request.socket.destroy();
            return;
          }
          response.writeHead(outcome, {
            location: "http://127.0.0.1:1",
            connection: "close",
          });
          response.end();
        });
      });
      await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
      try {
        const address = tcpAddress(server.address());
        const error = await createMerchantInitiatedPaymentAgainst(
          `http://127.0.0.1:${address.port}`
        );
        expect(requests).toBe(1);
        if (outcome === "reset") {
          expect(error._tag).toBe("NetworkError");
          expect(error).not.toHaveProperty("requestNotSent");
        } else {
          expect(error).toMatchObject({
            _tag: "ExternalAPIError",
            statusCode: outcome,
          });
        }
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  );
});

describe("NexiService hosted payment pages", () => {
  test("builds and sends the hosted-page request", async () => {
    const fetchMock = mockNexiFetch(
      Response.json({
        hostedPage: "https://pay.example.test",
        securityToken: "security-token",
      })
    );

    await runWithService(
      Effect.gen(function* () {
        const nexi = yield* NexiService;
        return yield* nexi.createHostedPaymentPage({
          orderId: nexiOrderId("order-id"),
          correlationId: nexiCorrelationId("correlation-id"),
          amount: "5000",
          currency: "CZK",
          locale: "en-US",
          resultUrl: "https://example.test/result",
          cancelUrl: "https://example.test/cancel",
          notificationUrl: "https://example.test/webhook",
          customer: {
            id: nexiCustomerReference("customer-id"),
            name: "Ada Lovelace",
            email: adaEmail,
            mobilePhone: {
              countryCallingCode: "420",
              nationalNumber: "777777777",
            },
          },
        });
      }),
      fetchMock
    );

    const call = firstFetchCall(fetchMock);
    expect(getUrl(call)).toBe(
      "https://nexi.example.test/api/phoenix-0.0/psp/api/v1/orders/hpp"
    );
    expect(getMethod(call)).toBe("POST");
    expect(getHeader(call, "X-API-KEY")).toBe("api-key");
    expect(getHeader(call, "Correlation-Id")).toBe("correlation-id");
    expect(getHeader(call, "Content-Type")).toContain("application/json");
    expect(await readJsonBody(call)).toEqual({
      order: {
        orderId: nexiOrderId("order-id"),
        amount: "5000",
        currency: "CZK",
        customerId: "customer-id",
        customerInfo: {
          cardHolderName: "Ada Lovelace",
          cardHolderEmail: adaEmail,
          mobilePhoneCountryCode: "420",
          mobilePhone: "777777777",
        },
      },
      paymentSession: {
        amount: "5000",
        language: "ENG",
        resultUrl: "https://example.test/result",
        cancelUrl: "https://example.test/cancel",
        notificationUrl: "https://example.test/webhook",
        paymentService: "CARDS",
        captureType: "IMPLICIT",
        actionType: "PAY",
      },
    });
  });

  test("rejects an empty hosted-payment security token", async () => {
    const fetchMock = mockNexiFetch(
      Response.json({
        hostedPage: "https://pay.example.test",
        securityToken: "",
      })
    );

    await expect(
      runWithService(
        Effect.gen(function* () {
          const nexi = yield* NexiService;
          return yield* nexi.createHostedPaymentPage({
            orderId: nexiOrderId("order-id"),
            correlationId: nexiCorrelationId("correlation-id"),
            amount: "5000",
            currency: "CZK",
            locale: "en-US",
            resultUrl: "https://example.test/result",
            cancelUrl: "https://example.test/cancel",
            notificationUrl: "https://example.test/webhook",
          });
        }),
        fetchMock
      )
    ).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // Nexi documents no idempotency key for POST /orders/hpp, so a failure
  // that may follow a committed creation must not be replayed automatically.
  test.each([
    ["a provider 5xx", () => Response.json({}, { status: 503 })],
    [
      "a transport failure",
      () => {
        throw new TypeError("fetch failed");
      },
    ],
  ])(
    "does not resend hosted payment page creation after %s",
    async (_label, respond) => {
      const fetchMock = mockFetch(async () => respond());

      const result = await runWithService(
        Effect.gen(function* () {
          const nexi = yield* NexiService;
          return yield* nexi
            .createHostedPaymentPage({
              orderId: nexiOrderId("order-id"),
              correlationId: nexiCorrelationId("correlation-id"),
              amount: "5000",
              currency: "CZK",
              locale: "en-US",
              resultUrl: "https://example.test/result",
              cancelUrl: "https://example.test/cancel",
              notificationUrl: "https://example.test/webhook",
            })
            .pipe(Effect.result);
        }),
        fetchMock
      );

      expect(Predicate.isTagged(result, "Failure")).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  );
});

const hostedPageResponse = () =>
  Response.json({
    hostedPage: "https://pay.example.test",
    securityToken: "security-token",
  });

const contractEnrollment = {
  action: "CONTRACT_CREATION",
  customerReference: nexiCustomerReference("customer-reference"),
  contractId: nexiContractId("contract-1"),
  contractType: "CIT",
} as const;

const createEnrollmentPage = (
  overrides: Partial<
    Parameters<NexiService["Service"]["createHostedPaymentPage"]>[0]
  > = {}
) =>
  Effect.gen(function* () {
    const nexi = yield* NexiService;
    return yield* nexi.createHostedPaymentPage({
      orderId: nexiOrderId("order-id"),
      correlationId: nexiCorrelationId("correlation-id"),
      amount: "0",
      currency: "CZK",
      locale: "en-US",
      resultUrl: "https://example.test/result",
      cancelUrl: "https://example.test/cancel",
      notificationUrl: "https://example.test/webhook",
      contract: contractEnrollment,
      ...overrides,
    });
  });

const createMerchantInitiatedPayment = (
  overrides: Partial<
    Parameters<NexiService["Service"]["createMerchantInitiatedPayment"]>[0]
  > = {}
) =>
  Effect.gen(function* () {
    const nexi = yield* NexiService;
    return yield* nexi.createMerchantInitiatedPayment({
      correlationId: nexiCorrelationId("mit-correlation-id"),
      contractId: nexiContractId("scheduled-contract"),
      orderId: nexiOrderId("mit-order-id"),
      amount: { amount: "349000", currency: "CZK" },
      customerReference: nexiCustomerReference("customer-reference"),
      customField: "unlimited-renewal",
      ...overrides,
    });
  });

const createScheduledEnrollmentPage = (
  purpose: "initial" | "replacement",
  overrides: Partial<
    Parameters<NexiService["Service"]["createHostedPaymentPage"]>[0]
  > = {}
) =>
  Effect.gen(function* () {
    const nexi = yield* NexiService;
    return yield* nexi.createHostedPaymentPage({
      orderId: nexiOrderId("scheduled-order-id"),
      correlationId: nexiCorrelationId("scheduled-correlation-id"),
      amount: purpose === "initial" ? "349000" : "0",
      currency: "CZK",
      locale: "en-US",
      resultUrl: "https://example.test/result",
      cancelUrl: "https://example.test/cancel",
      notificationUrl: "https://example.test/webhook",
      scheduledContractEnrollment: {
        purpose,
        customerReference: nexiCustomerReference("customer-reference"),
        contractId: nexiContractId(
          purpose === "initial" ? "new-contract" : "replace-1"
        ),
        contractFrequencyDays: NexiContractFrequencyDaysSchema.make(30),
        contractExpiryDate: "2030-01-01T00:00:00.000+01:00",
      },
      ...overrides,
    });
  });

const captureLogs = () => {
  const lines: string[] = [];
  const layer = Logger.layer([
    Logger.make((options) => {
      lines.push(
        JSON.stringify({
          message: options.message,
          annotations: options.fiber.getRef(References.CurrentLogAnnotations),
        })
      );
    }),
  ]);
  return { lines, layer };
};

/**
 * Runs `effect` on a TestClock stepped far below the request timeout until
 * it finishes, so retry backoff elapses instantly. Only for fetch stubs
 * that answer without real-time delays.
 */
const withInstantSleeps = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(effect);
    while (fiber.pollUnsafe() === undefined) {
      yield* TestClock.adjust("10 millis");
    }
    return yield* Fiber.join(fiber);
  }).pipe(Effect.provide(TestClock.layer()));

describe("NexiService hosted card contracts", () => {
  test("pays the order amount with the selected customer contract", async () => {
    const fetchMock = mockNexiFetch(hostedPageResponse());
    const logs = captureLogs();
    await runWithService(
      createEnrollmentPage({
        amount: "4250",
        customer: {
          name: "Test buyer",
          id: nexiCustomerReference("profile-customer"),
        },
        contract: { ...contractEnrollment, action: "SUBSEQUENT_PAYMENT" },
      }).pipe(Effect.provide(logs.layer)),
      fetchMock
    );
    expect(await readJsonBody(firstFetchCall(fetchMock))).toMatchObject({
      order: { amount: "4250", customerId: "customer-reference" },
      paymentSession: {
        amount: "4250",
        actionType: "PAY",
        recurrence: {
          action: "SUBSEQUENT_PAYMENT",
          contractId: "contract-1",
          contractType: "CIT",
        },
      },
    });
    expect(logs.lines.join(" ")).not.toContain("contract-1");
    expect(logs.lines.join(" ")).not.toContain("customer-reference");
  });

  test("verifies the card and creates the contract for the customer reference", async () => {
    const fetchMock = mockNexiFetch(hostedPageResponse());
    const logs = captureLogs();

    const result = await runWithService(
      createEnrollmentPage().pipe(Effect.provide(logs.layer)),
      fetchMock
    );

    expect(result.hostedPage).toBe("https://pay.example.test");
    expect(await readJsonBody(firstFetchCall(fetchMock))).toEqual({
      order: {
        orderId: "order-id",
        amount: "0",
        currency: "CZK",
        customerId: "customer-reference",
      },
      paymentSession: {
        amount: "0",
        language: "ENG",
        resultUrl: "https://example.test/result",
        cancelUrl: "https://example.test/cancel",
        notificationUrl: "https://example.test/webhook",
        paymentService: "CARDS",
        captureType: "IMPLICIT",
        actionType: "VERIFY",
        recurrence: {
          action: "CONTRACT_CREATION",
          contractId: "contract-1",
          contractType: "CIT",
        },
      },
    });
    const started = logs.lines.find((line) =>
      line.includes("hosted payment page request started")
    );
    expect(started).toContain('"hasCustomerId":true');
    expect(started).toContain('"hasContractEnrollment":true');
  });

  test.each([
    ["with its own customer id", nexiCustomerReference("profile-customer")],
    ["without a customer id", undefined],
  ])(
    "binds the contract to the enrollment's customer for a cardholder profile %s",
    async (_label, profileCustomerId) => {
      const fetchMock = mockNexiFetch(hostedPageResponse());

      await runWithService(
        createEnrollmentPage({
          customer: {
            ...(profileCustomerId && { id: profileCustomerId }),
            name: "Ada Lovelace",
          },
        }),
        fetchMock
      );

      const { order } = await readJsonBody(firstFetchCall(fetchMock));
      expect(order.customerId).toBe("customer-reference");
      expect(order.customerInfo).toEqual({ cardHolderName: "Ada Lovelace" });
    }
  );

  test("does not resend an enrollment hosted page after a provider 5xx", async () => {
    const fetchMock = mockFetch(async () => Response.json({}, { status: 503 }));

    const result = await runWithService(
      withInstantSleeps(createEnrollmentPage().pipe(Effect.result)),
      fetchMock
    );

    expect(Predicate.isTagged(result, "Failure")).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("rejects combining a saved-card contract and scheduled enrollment", async () => {
    const fetchMock = mockNexiFetch(hostedPageResponse());

    const result = await runWithService(
      createEnrollmentPage({
        scheduledContractEnrollment: {
          purpose: "initial",
          customerReference: nexiCustomerReference("customer-reference"),
          contractId: nexiContractId("scheduled-contract"),
          contractFrequencyDays: NexiContractFrequencyDaysSchema.make(30),
        },
      }).pipe(Effect.flip),
      fetchMock
    );

    expect(result).toMatchObject({ _tag: "ExternalAPIError" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("creates a scheduled contract with a paid first period", async () => {
    const fetchMock = mockNexiFetch(hostedPageResponse());

    await runWithService(createScheduledEnrollmentPage("initial"), fetchMock);

    expect(await readJsonBody(firstFetchCall(fetchMock))).toEqual({
      order: {
        orderId: "scheduled-order-id",
        amount: "349000",
        currency: "CZK",
        customerId: "customer-reference",
      },
      paymentSession: {
        amount: "349000",
        language: "ENG",
        resultUrl: "https://example.test/result",
        cancelUrl: "https://example.test/cancel",
        notificationUrl: "https://example.test/webhook",
        paymentService: "CARDS",
        captureType: "IMPLICIT",
        actionType: "PAY",
        recurrence: {
          action: "CONTRACT_CREATION",
          contractId: "new-contract",
          contractType: "MIT_SCHEDULED",
          contractFrequency: "30",
          contractExpiryDate: "2030-01-01T00:00:00.000+01:00",
        },
      },
    });
  });

  test("verifies a replacement as a new scheduled contract without charging", async () => {
    const fetchMock = mockNexiFetch(hostedPageResponse());

    await runWithService(
      createScheduledEnrollmentPage("replacement"),
      fetchMock
    );

    expect(await readJsonBody(firstFetchCall(fetchMock))).toEqual({
      order: {
        orderId: "scheduled-order-id",
        amount: "0",
        currency: "CZK",
        customerId: "customer-reference",
      },
      paymentSession: {
        amount: "0",
        language: "ENG",
        resultUrl: "https://example.test/result",
        cancelUrl: "https://example.test/cancel",
        notificationUrl: "https://example.test/webhook",
        paymentService: "CARDS",
        captureType: "IMPLICIT",
        actionType: "VERIFY",
        recurrence: {
          action: "CONTRACT_CREATION",
          contractId: "replace-1",
          contractType: "MIT_SCHEDULED",
          contractFrequency: "30",
          contractExpiryDate: "2030-01-01T00:00:00.000+01:00",
        },
      },
    });
  });

  test.each([
    ["initial", "0"],
    ["replacement", "349000"],
  ] as const)(
    "rejects a %s scheduled-contract amount mismatch before contacting Nexi",
    async (purpose, amount) => {
      const fetchMock = mockNexiFetch(hostedPageResponse());
      const result = await runWithService(
        createScheduledEnrollmentPage(purpose, { amount }).pipe(Effect.flip),
        fetchMock
      );

      expect(result).toMatchObject({ _tag: "ExternalAPIError" });
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );
});

describe("NexiService merchant-initiated payments", () => {
  test("submits one scheduled charge and exposes an order for reconciliation", async () => {
    const fetchMock = mockNexiFetch(
      Response.json({
        orderId: "mit-order-id",
        operation: {
          orderId: "mit-order-id",
          operationId: "mit-operation-id",
          operationType: "AUTHORIZATION",
          operationResult: "PENDING",
          operationAmount: "349000",
          operationCurrency: "CZK",
        },
      })
    );

    const result = await runWithService(
      createMerchantInitiatedPayment(),
      fetchMock
    );

    expect(result).toMatchObject({
      status: "submitted",
      orderId: "mit-order-id",
      operation: {
        orderId: "mit-order-id",
        operationId: "mit-operation-id",
        operationType: "AUTHORIZATION",
        operationResult: "PENDING",
        amount: "349000",
        currency: "CZK",
      },
    });
    expect(getMethod(firstFetchCall(fetchMock))).toBe("POST");
    expect(getUrl(firstFetchCall(fetchMock))).toBe(
      "https://nexi.example.test/api/phoenix-0.0/psp/api/v1/orders/mit"
    );
    expect(getHeader(firstFetchCall(fetchMock), "X-API-KEY")).toBe("api-key");
    expect(getHeader(firstFetchCall(fetchMock), "Correlation-Id")).toBe(
      "mit-correlation-id"
    );
    expect(await readJsonBody(firstFetchCall(fetchMock))).toEqual({
      contractId: "scheduled-contract",
      order: {
        orderId: "mit-order-id",
        amount: "349000",
        currency: "CZK",
        customerId: "customer-reference",
        customField: "unlimited-renewal",
      },
      captureType: "IMPLICIT",
    });
  });

  test("accepts the documented bodyless 201 response as submitted", async () => {
    const fetchMock = mockFetch(
      async () => new Response(null, { status: 201 })
    );

    const result = await runWithService(
      createMerchantInitiatedPayment(),
      fetchMock
    );

    expect(result).toEqual({
      status: "submitted",
      orderId: nexiOrderId("mit-order-id"),
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("does not retry a server failure because the charge outcome is uncertain", async () => {
    const fetchMock = mockFetch(async () =>
      Response.json({ errors: [{ code: "GW0001" }] }, { status: 503 })
    );

    const result = await runWithService(
      createMerchantInitiatedPayment().pipe(Effect.flip),
      fetchMock
    );

    expect(result).toMatchObject({
      _tag: "ExternalAPIError",
      operation: "Create merchant-initiated payment",
      statusCode: 503,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

const listContracts = (customerId = "customer-id") =>
  Effect.gen(function* () {
    const nexi = yield* NexiService;
    return yield* nexi.listCustomerContracts({
      customerId: nexiCustomerReference(customerId),
      correlationId: nexiCorrelationId("correlation-id"),
    });
  });

const cardContractEntry = {
  contractType: "CIT",
  paymentMethod: "CARD",
  paymentCircuit: "VISA",
  paymentInstrumentInfo: "***6152",
};

describe("NexiService customer contracts", () => {
  test("lists card contracts with a normalized circuit and masked suffix only", async () => {
    const fetchMock = mockNexiFetch(
      Response.json({
        customerId: "customer/1",
        contracts: [
          {
            ...cardContractEntry,
            contractId: "contract-visa",
            paymentCircuit: "visa",
          },
          {
            ...cardContractEntry,
            contractId: "contract-mc",
            contractType: "MIT_UNSCHEDULED",
            paymentCircuit: "MasterCard",
            paymentInstrumentInfo: "***42",
          },
          {
            ...cardContractEntry,
            contractId: "contract-apm",
            paymentMethod: "APM",
            paymentCircuit: "BANCOMAT_PAY",
          },
          {
            ...cardContractEntry,
            contractId: "contract-raw",
            contractType: "MIT_SCHEDULED",
            paymentCircuit: "SOME_OTHER_CIRCUIT",
            paymentInstrumentInfo: "card ending 1234",
          },
          {
            contractId: "contract-bare",
            contractType: "CIT",
            paymentMethod: "CARD",
          },
        ],
      })
    );

    const result = await runWithService(listContracts("customer/1"), fetchMock);

    expect(result).toEqual([
      {
        contractId: nexiContractId("contract-visa"),
        contractType: "CIT",
        circuit: "VISA",
        maskedInstrumentSuffix: "6152",
      },
      {
        contractId: nexiContractId("contract-mc"),
        contractType: "MIT_UNSCHEDULED",
        circuit: "MC",
        maskedInstrumentSuffix: "42",
      },
      {
        contractId: nexiContractId("contract-raw"),
        contractType: "MIT_SCHEDULED",
      },
      {
        contractId: nexiContractId("contract-bare"),
        contractType: "CIT",
      },
    ]);
    const call = firstFetchCall(fetchMock);
    expect(getUrl(call)).toBe(
      "https://nexi.example.test/api/phoenix-0.0/psp/api/v1/contracts/customers/customer%2F1"
    );
    expect(getMethod(call)).toBe("GET");
    expect(getHeader(call, "X-API-KEY")).toBe("api-key");
    expect(getHeader(call, "Correlation-Id")).toBe("correlation-id");
  });

  test("skips malformed card entries with a warning that omits instrument details", async () => {
    const fetchMock = mockNexiFetch(
      Response.json({
        customerId: "customer-id",
        contracts: [
          { ...cardContractEntry, contractId: "   " },
          { ...cardContractEntry, contractId: "x".repeat(19) },
          {
            ...cardContractEntry,
            contractId: "contract-bad-type",
            contractType: "NOT_A_TYPE",
          },
          {
            ...cardContractEntry,
            contractType: undefined,
            contractId: "contract-no-type",
          },
          {
            ...cardContractEntry,
            paymentMethod: undefined,
            contractId: "contract-no-method",
          },
          {
            ...cardContractEntry,
            paymentMethod: " ",
            contractId: "contract-blank-method",
          },
          { ...cardContractEntry, paymentMethod: "APM", contractId: "apm-1" },
          {
            ...cardContractEntry,
            contractId: "contract-valid",
            contractExpiryDate: null,
            contractFrequency: null,
          },
        ],
      })
    );
    const logs = captureLogs();

    const result = await runWithService(
      listContracts().pipe(Effect.provide(logs.layer)),
      fetchMock
    );

    expect(result.map(({ contractId }) => contractId)).toEqual([
      nexiContractId("contract-valid"),
    ]);
    const warning = logs.lines.find((line) =>
      line.includes("malformed card contract entries")
    );
    expect(warning).toContain('"malformedEntryCount":6');
    expect(warning).toContain('"correlationId":"correlation-id"');
    for (const line of logs.lines) {
      expect(line).not.toContain("6152");
      expect(line).not.toContain("customer-id");
    }
  });

  test("treats a customer-only response as an empty contract list", async () => {
    const fetchMock = mockNexiFetch(
      Response.json({ customerId: "customer-id" })
    );

    expect(await runWithService(listContracts(), fetchMock)).toEqual([]);
  });

  test("fails closed on a malformed response envelope", async () => {
    const fetchMock = mockNexiFetch(
      Response.json({ customerId: "customer-id", contracts: "none" })
    );

    const result = await runWithService(
      listContracts().pipe(Effect.flip),
      fetchMock
    );

    expect(result._tag).toBe("ExternalAPIError");
    expect(result.message).toContain("invalid response");
  });

  test("retries a contract list after a provider 5xx", async () => {
    let calls = 0;
    const fetchMock = mockFetch(async () =>
      calls++ === 0
        ? Response.json({}, { status: 503 })
        : Response.json({
            customerId: "customer-id",
            contracts: [{ ...cardContractEntry, contractId: "contract-1" }],
          })
    );

    const result = await runWithService(
      withInstantSleeps(listContracts()),
      fetchMock
    );

    expect(result).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("fails an unknown customer with its 404 without retrying", async () => {
    const fetchMock = mockNexiFetch(new Response(null, { status: 404 }));

    const result = await runWithService(
      listContracts().pipe(Effect.flip),
      fetchMock
    );

    expect(result).toMatchObject({
      _tag: "ExternalAPIError",
      operation: "List customer contracts",
      statusCode: 404,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

const deactivateContract = (contractId = "contract-1") =>
  Effect.gen(function* () {
    const nexi = yield* NexiService;
    return yield* nexi.deactivateContract({
      contractId: nexiContractId(contractId),
      correlationId: nexiCorrelationId("correlation-id"),
    });
  });

describe("NexiService contract deactivation", () => {
  test("posts the deactivation and accepts an empty success body", async () => {
    const fetchMock = mockNexiFetch(new Response("", { status: 200 }));

    await runWithService(deactivateContract("contract#1"), fetchMock);

    const call = firstFetchCall(fetchMock);
    expect(getUrl(call)).toBe(
      "https://nexi.example.test/api/phoenix-0.0/psp/api/v1/contracts/contract%231/deactivation"
    );
    expect(getMethod(call)).toBe("POST");
    expect(getHeader(call, "X-API-KEY")).toBe("api-key");
    expect(getHeader(call, "Correlation-Id")).toBe("correlation-id");
  });

  test("accepts a 204 deactivation response", async () => {
    const fetchMock = mockNexiFetch(new Response(null, { status: 204 }));

    await runWithService(deactivateContract(), fetchMock);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["a provider 5xx", () => Response.json({}, { status: 503 })],
    [
      "a transport failure",
      () => {
        throw new TypeError("fetch failed");
      },
    ],
  ])("retries a deactivation after %s", async (_label, failFirst) => {
    let calls = 0;
    const fetchMock = mockFetch(async () =>
      calls++ === 0 ? failFirst() : new Response("", { status: 200 })
    );

    await runWithService(withInstantSleeps(deactivateContract()), fetchMock);

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("fails an unknown contract with its 404 without retrying", async () => {
    const fetchMock = mockNexiFetch(
      Response.json(
        { errors: [{ code: "PS0001", description: "Contract not found" }] },
        { status: 404 }
      )
    );

    const result = await runWithService(
      deactivateContract().pipe(Effect.flip),
      fetchMock
    );

    expect(result).toMatchObject({
      _tag: "ExternalAPIError",
      operation: "Deactivate contract",
      statusCode: 404,
      message: "Contract not found",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("NexiService verifyPaymentOutcome", () => {
  test("retries an order lookup after a provider 5xx", async () => {
    let calls = 0;
    const fetchMock = mockFetch(async () =>
      calls++ === 0
        ? Response.json({}, { status: 503 })
        : Response.json({ orderId: "order-id", operations: [] })
    );

    await runWithService(
      Effect.gen(function* () {
        const nexi = yield* NexiService;
        return yield* nexi.getOrder({
          orderId: nexiOrderId("order-id"),
          correlationId: nexiCorrelationId("correlation-id"),
        });
      }),
      fetchMock
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("classifies success, failure, pending, and mismatches", async () => {
    const cases: Array<{
      name: string;
      order: OrderResponse;
      status: PaymentOutcomeStatus;
      mismatches: Array<PaymentVerificationResult["mismatches"][number]>;
      operationId?: PaymentVerificationResult["provider"]["operationId"];
    }> = [
      {
        name: "success",
        order: {
          orderStatus: {
            order: {
              orderId: nexiOrderId("order-id"),
              amount: "5000",
              currency: "CZK",
            },
          },
          operations: [
            {
              operationId: nexiOperationId("capture-id"),
              operationType: "CAPTURE",
              operationResult: "EXECUTED",
              operationAmount: "5000",
              operationCurrency: "CZK",
              securityToken: "security-token",
            },
          ],
        },
        status: "success",
        mismatches: [],
      },
      {
        name: "failure",
        order: {
          orderStatus: {
            order: {
              orderId: nexiOrderId("order-id"),
              amount: "5000",
              currency: "CZK",
            },
          },
          operations: [
            {
              operationId: nexiOperationId("declined-id"),
              operationType: "AUTHORIZATION",
              operationResult: "DECLINED",
            },
          ],
        },
        status: "failure",
        mismatches: [],
      },
      {
        name: "pending",
        order: {
          orderStatus: {
            authorizedAmount: "0",
            capturedAmount: "0.00",
            lastOperationType: "PENDING",
            order: {
              orderId: nexiOrderId("order-id"),
              amount: "5000",
              currency: "CZK",
            },
          },
          operations: [],
        },
        status: "pending",
        mismatches: [],
      },
      {
        name: "mismatch",
        order: {
          orderStatus: {
            order: {
              orderId: nexiOrderId("order-id"),
              amount: "5000",
              currency: "CZK",
            },
          },
          operations: [
            {
              operationId: nexiOperationId("capture-id"),
              operationType: "CAPTURE",
              operationResult: "EXECUTED",
              operationAmount: "9999",
              operationCurrency: "CZK",
              securityToken: "security-token",
            },
          ],
        },
        status: "failure",
        mismatches: ["amount"],
      },
      {
        name: "paid order refunded in the back office",
        order: {
          orderStatus: {
            lastOperationType: "REFUND",
            order: {
              orderId: nexiOrderId("order-id"),
              amount: "5000",
              currency: "CZK",
            },
          },
          operations: [
            {
              operationId: nexiOperationId("capture-id"),
              operationType: "CAPTURE",
              operationResult: "EXECUTED",
              operationAmount: "5000",
              operationCurrency: "CZK",
              securityToken: "security-token",
            },
            {
              operationId: nexiOperationId("refund-id"),
              operationType: "REFUND",
              operationResult: "VOIDED",
              operationAmount: "5000",
              operationCurrency: "CZK",
            },
          ],
        },
        status: "failure",
        mismatches: [],
        operationId: nexiOperationId("capture-id"),
      },
      {
        name: "voided refund without a settled payment",
        order: {
          orderStatus: {
            lastOperationType: "REFUND",
            order: {
              orderId: nexiOrderId("order-id"),
              amount: "5000",
              currency: "CZK",
            },
          },
          operations: [
            {
              operationId: nexiOperationId("refund-id"),
              operationType: "REFUND",
              operationResult: "VOIDED",
              operationAmount: "5000",
              operationCurrency: "CZK",
            },
          ],
        },
        status: "pending",
        mismatches: [],
      },
    ];

    for (const item of cases) {
      const fetchMock = mockNexiFetch(Response.json(item.order));
      const result = await runWithService(
        Effect.gen(function* () {
          const nexi = yield* NexiService;
          return yield* nexi.verifyPaymentOutcome({
            orderId: nexiOrderId("order-id"),
            correlationId: nexiCorrelationId(item.name),
            amount: "5000",
            currency: "CZK",
            securityToken: "security-token",
          });
        }),
        fetchMock
      );

      expect(result.status).toBe(item.status);
      expect(result.mismatches).toEqual(item.mismatches);
      if (item.operationId) {
        expect(result.provider.operationId).toBe(item.operationId);
      }
      expect(result.provider.operationCount).toBe(
        item.order.operations?.length ?? 0
      );
      if (item.name === "pending") {
        expect(result.provider.authorizedAmount).toBe("0");
        expect(result.provider.capturedAmount).toBe("0.00");
      }
    }
  });

  test("maps provider status codes to ExternalAPIError", async () => {
    const fetchMock = mockNexiFetch(
      Response.json(
        {
          status: 422,
          message: "Provider rejected",
          errors: [{ description: "Invalid amount" }],
        },
        { status: 422 }
      )
    );
    const result = await runWithService(
      Effect.gen(function* () {
        const nexi = yield* NexiService;
        return yield* nexi
          .verifyPaymentOutcome({
            orderId: nexiOrderId("order-id"),
            correlationId: nexiCorrelationId("correlation-id"),
            amount: "5000",
            currency: "CZK",
            securityToken: "security-token",
          })
          .pipe(Effect.result);
      }),
      fetchMock
    );

    expect(Predicate.isTagged(result, "Failure")).toBe(true);
    if (Predicate.isTagged(result, "Failure")) {
      expect(Predicate.isTagged(result.failure, "ExternalAPIError")).toBe(true);
      expect(result.failure).toMatchObject({
        service: "Nexi",
        operation: "Get order",
        statusCode: 422,
        message: "Provider rejected",
        cause: [{ description: "Invalid amount" }],
      });
    }
  });

  test("stops retrying an unanswered order lookup at its deadline", async () => {
    const fetchMock = mockFetch(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(init.signal?.reason)
          );
        })
    );
    const { finished, result } = await runWithService(
      Effect.gen(function* () {
        const nexi = yield* NexiService;
        const lookup = yield* Effect.forkChild(
          nexi
            .verifyPaymentOutcome({
              orderId: nexiOrderId("order-id"),
              correlationId: nexiCorrelationId("correlation-id"),
              amount: "5000",
              currency: "CZK",
              securityToken: "security-token",
              deadline: "2500 millis",
            })
            .pipe(Effect.result)
        );
        for (let step = 0; step < 25; step += 1) {
          yield* TestClock.adjust("100 millis");
        }
        const finished = lookup.pollUnsafe() !== undefined;
        if (!finished) yield* Fiber.interrupt(lookup);
        return {
          finished,
          result: finished ? yield* Fiber.join(lookup) : undefined,
        };
      }).pipe(Effect.provide(TestClock.layer())),
      fetchMock
    );

    expect(finished).toBe(true);
    expect(result).toMatchObject({
      failure: {
        _tag: "NetworkError",
        message: "Nexi order lookup exceeded its deadline",
      },
    });
    // The 1-second request timeout fired and the lookup was retried before
    // the deadline stopped it.
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});

describe("NexiService patient order lookup", () => {
  const paidOrder = () =>
    Response.json({ orderId: "order-id", operations: [] });
  const verifyThroughOutage = ({
    failureStatus = 503,
    failureHeaders,
    failureBody = {},
    outageMilliseconds,
    patient,
  }: {
    readonly failureStatus?: number;
    readonly failureHeaders?: Record<string, string>;
    readonly failureBody?: Schema.Json;
    readonly outageMilliseconds: number;
    readonly patient?: true;
  }) => {
    const logs = captureLogs();
    let elapsedMilliseconds = 0;
    const askedAt: number[] = [];
    const fetchMock = mockFetch(async () => {
      askedAt.push(elapsedMilliseconds);
      return elapsedMilliseconds < outageMilliseconds
        ? Response.json(failureBody, {
            status: failureStatus,
            headers: failureHeaders,
          })
        : paidOrder();
    });
    return runWithService(
      Effect.gen(function* () {
        const nexi = yield* NexiService;
        const lookup = yield* Effect.forkChild(
          nexi
            .verifyPaymentOutcome({
              orderId: nexiOrderId("order-id"),
              correlationId: nexiCorrelationId("correlation-id"),
              amount: "5000",
              currency: "CZK",
              securityToken: "security-token",
              patient,
            })
            .pipe(Effect.result)
        );
        while (lookup.pollUnsafe() === undefined) {
          elapsedMilliseconds += 10;
          yield* TestClock.adjust("10 millis");
        }
        const result = yield* Fiber.join(lookup);
        return {
          answered: Result.isSuccess(result),
          askedAt,
          elapsedMilliseconds,
          lines: logs.lines,
        };
      }).pipe(Effect.provide(Layer.merge(TestClock.layer(), logs.layer))),
      fetchMock
    );
  };

  test("outlasts a ten-second outage", async () => {
    const lookup = await verifyThroughOutage({
      outageMilliseconds: 10_000,
      patient: true,
    });

    expect(lookup.answered).toBe(true);
    expect(lookup.elapsedMilliseconds).toBeLessThan(30_000);
  });

  test("gives up within thirty seconds on an outage that lasts", async () => {
    const lookup = await verifyThroughOutage({
      outageMilliseconds: Number.POSITIVE_INFINITY,
      patient: true,
    });

    expect(lookup.answered).toBe(false);
    expect(lookup.elapsedMilliseconds).toBeGreaterThan(10_000);
    expect(lookup.elapsedMilliseconds).toBeLessThanOrEqual(30_000);
  });

  test("keeps an ordinary lookup as short as before", async () => {
    const lookup = await verifyThroughOutage({
      outageMilliseconds: Number.POSITIVE_INFINITY,
    });

    expect(lookup.answered).toBe(false);
    expect(lookup.askedAt).toHaveLength(4);
    expect(lookup.elapsedMilliseconds).toBeLessThan(1_500);
  });

  test.each([429, 503])(
    "waits as long as a %i answer asks before the next try",
    async (failureStatus) => {
      const lookup = await verifyThroughOutage({
        failureStatus,
        failureHeaders: { "Retry-After": "5" },
        outageMilliseconds: 4_000,
        patient: true,
      });

      expect(lookup.answered).toBe(true);
      expect(lookup.askedAt).toHaveLength(2);
      expect(lookup.askedAt[1]).toBeGreaterThanOrEqual(5_000);
    }
  );

  test("stops at once when Nexi asks for a longer wait than the lookup has", async () => {
    const lookup = await verifyThroughOutage({
      failureHeaders: { "Retry-After": "120" },
      outageMilliseconds: Number.POSITIVE_INFINITY,
      patient: true,
    });

    expect(lookup.answered).toBe(false);
    expect(lookup.askedAt).toHaveLength(1);
  });

  test("logs each failed try by its status, requested wait and code alone", async () => {
    const lookup = await verifyThroughOutage({
      failureHeaders: { "Retry-After": "1" },
      failureBody: {
        errors: [
          { code: "SYS503", description: `synthetic ${mustNotLeakEmail}` },
        ],
      },
      outageMilliseconds: 1_500,
      patient: true,
    });

    const failedTries = lookup.lines.filter((line) =>
      line.includes('"statusCode":503')
    );
    expect(failedTries).toHaveLength(lookup.askedAt.length - 1);
    for (const line of failedTries) {
      expect(line).toContain('"retryAfterSeconds":1');
      expect(line).toContain('"unrecognizedErrorCode":"SYS503"');
    }
    expect(lookup.lines.join()).not.toContain(mustNotLeakEmail);
  });

  test.each(["Jana", "JANA", "+420123456789", mustNotLeakEmail, "12345"])(
    "never logs %s when Nexi puts it in the code field",
    async (code) => {
      const lookup = await verifyThroughOutage({
        failureBody: { errors: [{ code, description: "synthetic" }] },
        outageMilliseconds: 50,
        patient: true,
      });

      const lines = lookup.lines.join();
      expect(lines).toContain('"unrecognizedErrorCode":"unrecognized"');
      expect(lines).not.toContain(code);
    }
  );
});

describe("NexiService verifyPaymentOutcome evidence", () => {
  const verify = (
    order: Schema.Json,
    input: {
      readonly currency?: "CZK" | "EUR";
      readonly securityToken?: string | null;
    } = { currency: "CZK" }
  ) =>
    runWithService(
      Effect.gen(function* () {
        const nexi = yield* NexiService;
        return yield* nexi.verifyPaymentOutcome({
          orderId: nexiOrderId("order-id"),
          correlationId: nexiCorrelationId("correlation-id"),
          amount: "5000",
          securityToken: "security-token",
          ...input,
        });
      }),
      mockNexiFetch(Response.json(order))
    );

  test("reports every contradicted payment fact in check order", async () => {
    const result = await verify({
      orderStatus: {
        order: { orderId: "other-order", amount: "5000", currency: "CZK" },
      },
      operations: [
        {
          operationId: "capture-id",
          operationType: "CAPTURE",
          operationResult: "EXECUTED",
          operationAmount: "4000",
          operationCurrency: "EUR",
          securityToken: "other-token",
        },
      ],
    });

    expect(result.status).toBe("failure");
    expect(result.mismatches).toEqual([
      "orderId",
      "amount",
      "currency",
      "securityToken",
    ]);
    expect(result.provider).toMatchObject({
      orderId: nexiOrderId("other-order"),
      operationId: nexiOperationId("capture-id"),
      amount: "4000",
      currency: "EUR",
      orderStatus: "EXECUTED",
      captureExecuted: true,
    });
  });

  test("checks the order's security token only when Nexi reports one", async () => {
    const pendingOrder = (securityToken: string) => ({
      securityToken,
      orderStatus: {
        lastOperationType: "PENDING",
        order: { orderId: "order-id", amount: "5000", currency: "CZK" },
      },
    });

    const emptyToken = await verify(pendingOrder(""));
    const otherToken = await verify(pendingOrder("other-token"));

    expect(emptyToken.status).toBe("pending");
    expect(emptyToken.mismatches).toEqual([]);
    expect(otherToken.status).toBe("failure");
    expect(otherToken.mismatches).toEqual(["securityToken"]);
  });

  test("compares no security token for a payment without a payment page", async () => {
    const order = {
      securityToken: "nexi-own-token",
      orderStatus: {
        order: { orderId: "order-id", amount: "5000", currency: "CZK" },
      },
      operations: [
        {
          operationId: "capture-id",
          operationType: "CAPTURE",
          operationResult: "EXECUTED",
          operationAmount: "5000",
          operationCurrency: "CZK",
        },
      ],
    };
    expect(
      await verify(order, { currency: "CZK", securityToken: null })
    ).toMatchObject({ status: "success", mismatches: [] });
    expect(await verify(order)).toMatchObject({
      status: "failure",
      mismatches: ["securityToken"],
    });
  });

  test("fails a payment whose last operation type is a failure status in any case", async () => {
    const result = await verify({
      orderStatus: {
        lastOperationType: "denied",
        order: { orderId: "order-id", amount: "5000", currency: "CZK" },
      },
      operations: [],
    });

    expect(result.status).toBe("failure");
    expect(result.mismatches).toEqual([]);
    expect(result.provider.orderStatus).toBe("denied");
    expect(result.provider.operationId).toBeUndefined();
    expect(result.provider.captureExecuted).toBe(false);
  });

  test("reports the failed operation when nothing executed", async () => {
    const result = await verify({
      orderStatus: {
        lastOperationType: "AUTHORIZATION",
        order: { orderId: "order-id", amount: "5000", currency: "CZK" },
      },
      operations: [
        {
          operationId: "pending-id",
          operationType: "AUTHORIZATION",
          operationResult: "PENDING",
        },
        {
          operationId: "declined-id",
          operationType: "AUTHORIZATION",
          operationResult: "DECLINED",
        },
      ],
    });

    expect(result.status).toBe("failure");
    expect(result.provider.operationId).toBe(nexiOperationId("declined-id"));
    expect(result.provider.orderStatus).toBe("DECLINED");
    expect(result.provider.operationCount).toBe(2);
  });

  test.each(["AUTHORIZED", "SOMETHING_NEW", undefined])(
    "keeps a payment open when a declined try sits next to one reported as %p",
    async (operationResult) => {
      const declined = {
        operationId: "declined-id",
        operationType: "AUTHORIZATION",
        operationResult: "DECLINED",
      };
      const second = {
        operationId: "second-id",
        operationType: "AUTHORIZATION",
        ...(operationResult && { operationResult }),
      };

      for (const operations of [
        [declined, second],
        [second, declined],
      ]) {
        const result = await verify({
          orderStatus: {
            lastOperationType: "AUTHORIZATION",
            order: { orderId: "order-id", amount: "5000", currency: "CZK" },
          },
          operations,
        });

        expect(result.status).toBe("pending");
        expect(result.provider.operationsHoldNoMoney).toBe(false);
      }
    }
  );

  describe("once a captured payment was given back", () => {
    const operation = (
      operationType: string,
      operationResult: string,
      operationAmount = "5000"
    ) => ({
      operationId: `${operationType}-${operationResult}`,
      operationType,
      operationResult,
      operationAmount,
      operationCurrency: "CZK",
    });
    const verifyOperations = (operations: readonly Schema.Json[]) =>
      verify({
        orderStatus: {
          order: { orderId: "order-id", amount: "5000", currency: "CZK" },
        },
        operations,
      });
    const capture = operation("CAPTURE", "EXECUTED");

    test.each([
      ["a full refund", operation("REFUND", "EXECUTED")],
      ["a refund before settlement", operation("REFUND", "VOIDED")],
      ["a void", operation("VOID", "VOIDED")],
    ])("never reports it paid after %s", async (_name, given) => {
      const result = await verifyOperations([capture, given]);

      expect(result.mismatches).toEqual([]);
      expect(result.status).toBe("failure");
      expect(result.provider.money).toBe("returned");
    });

    test("decides nothing after a partial refund", async () => {
      const result = await verifyOperations([
        capture,
        operation("REFUND", "EXECUTED", "1000"),
      ]);

      expect(result.status).toBe("pending");
      expect(result.provider.money).toBe("partly_returned");
    });

    test("reports a second full payment after a refunded one as paid", async () => {
      const result = await verifyOperations([
        capture,
        operation("REFUND", "EXECUTED"),
        capture,
      ]);

      expect(result.status).toBe("success");
    });
  });

  test("reads the captured amount rather than the authorized one", async () => {
    const operation = (operationType: string, operationAmount: string) => ({
      operationId: operationType,
      operationType,
      operationResult: "EXECUTED",
      operationAmount,
      operationCurrency: "CZK",
    });
    const result = await verify({
      orderStatus: {
        order: { orderId: "order-id", amount: "5000", currency: "CZK" },
      },
      operations: [
        operation("AUTHORIZATION", "5000"),
        operation("CAPTURE", "4000"),
      ],
    });

    expect(result.mismatches).toEqual(["amount"]);
    expect(result.status).toBe("failure");
  });

  test("reports that a payment with the wrong amount was refunded", async () => {
    const capture = {
      operationId: "capture-id",
      operationType: "CAPTURE",
      operationResult: "EXECUTED",
      operationAmount: "4000",
      operationCurrency: "CZK",
    };
    const verifyOperations = (operations: readonly Schema.Json[]) =>
      verify({
        orderStatus: {
          order: { orderId: "order-id", amount: "5000", currency: "CZK" },
        },
        operations,
      });

    const held = await verifyOperations([capture]);
    expect(held.mismatches).toEqual(["amount"]);
    expect(held.provider.money).toBe("kept");

    const refunded = await verifyOperations([
      capture,
      { ...capture, operationId: "refund-id", operationType: "REFUND" },
    ]);
    expect(refunded.mismatches).toEqual(["amount"]);
    expect(refunded.provider.money).toBe("returned");
  });

  test("keeps the operation ID absent when the successful capture omits it", async () => {
    const result = await verify({
      orderStatus: {
        order: { orderId: "order-id", amount: "5000", currency: "CZK" },
      },
      operations: [
        {
          operationId: "declined-id",
          operationType: "AUTHORIZATION",
          operationResult: "DECLINED",
        },
        {
          operationType: "CAPTURE",
          operationResult: "EXECUTED",
        },
      ],
    });

    expect(result.status).toBe("success");
    expect(result.provider.orderStatus).toBe("EXECUTED");
    expect(result.provider.operationId).toBeUndefined();
  });

  test("reads an executed authorization's amount and the response order ID without an order status", async () => {
    const result = await verify(
      {
        orderId: "order-id",
        securityToken: "other-token",
        operations: [
          {
            operationId: "authorization-id",
            operationType: "AUTHORIZATION",
            operationResult: "EXECUTED",
            amount: { amount: "5000", currency: "EUR" },
            securityToken: "security-token",
          },
        ],
      },
      { currency: "EUR" }
    );

    expect(result.status).toBe("success");
    expect(result.mismatches).toEqual([]);
    expect(result.provider).toEqual({
      orderId: nexiOrderId("order-id"),
      operationId: nexiOperationId("authorization-id"),
      operationCount: 1,
      operationsHoldNoMoney: false,
      money: "kept",
      amount: "5000",
      currency: "EUR",
      authorizedAmount: undefined,
      capturedAmount: undefined,
      orderStatus: "EXECUTED",
      captureExecuted: true,
    });
  });

  test("keeps the submitted order ID and reports no amount when Nexi reports neither", async () => {
    const withoutCurrency = await verify({}, {});
    const withCurrency = await verify({});

    expect(withoutCurrency.provider.orderId).toBe(nexiOrderId("order-id"));
    expect(withoutCurrency.provider.operationCount).toBe(0);
    expect(withoutCurrency.provider.amount).toBeUndefined();
    expect(withoutCurrency.mismatches).toEqual(["orderId", "amount"]);
    expect(withCurrency.mismatches).toEqual(["orderId", "amount", "currency"]);
    expect(withCurrency.status).toBe("failure");
  });
});

describe("NexiService request retries", () => {
  test("gives up on an unanswered order lookup within its worst-case duration", async () => {
    const fetchMock = mockFetch(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(init.signal?.reason)
          );
        })
    );
    const { elapsedMilliseconds, result } = await runWithService(
      Effect.gen(function* () {
        const nexi = yield* NexiService;
        const lookup = yield* Effect.forkChild(
          nexi
            .getOrder({
              orderId: nexiOrderId("order-id"),
              correlationId: nexiCorrelationId("correlation-id"),
            })
            .pipe(Effect.result)
        );
        let elapsedMilliseconds = 0;
        while (lookup.pollUnsafe() === undefined) {
          yield* TestClock.adjust("10 millis");
          elapsedMilliseconds += 10;
        }
        return { elapsedMilliseconds, result: yield* Fiber.join(lookup) };
      }).pipe(Effect.provide(TestClock.layer())),
      fetchMock
    );

    expect(result).toMatchObject({
      failure: { _tag: "NetworkError", timedOut: true },
    });
    // The first attempt and three retries each wait out the request timeout.
    expect(fetchMock.mock.calls).toHaveLength(4);
    expect(elapsedMilliseconds).toBeGreaterThan(4 * config.apiTimeout);
    expect(elapsedMilliseconds).toBeLessThanOrEqual(
      Duration.toMillis(getNexiRequestWorstCaseDuration(config.apiTimeout))
    );
  });
});

describe("NexiService administration reads", () => {
  test("returns an allowlisted order with normalized timestamps and all operations", async () => {
    const fetchMock = mockNexiFetch(
      Response.json({
        securityToken: "must-not-leak",
        orderStatus: {
          authorizedAmount: "5000",
          capturedAmount: "5000",
          lastOperationTime: "2026-08-06 10:01:00.000",
          lastOperationType: "REFUND",
          order: {
            orderId: nexiOrderId("order#id"),
            amount: "5000",
            currency: "CZK",
            customerInfo: { cardHolderEmail: mustNotLeakEmail },
          },
        },
        operations: [
          {
            orderId: nexiOrderId("order#id"),
            operationId: nexiOperationId("capture-id"),
            channel: "ECOMMERCE",
            operationType: "CAPTURE",
            operationResult: "EXECUTED",
            operationTime: "2026-08-06 10:00:00.000",
            operationAmount: "5000",
            operationCurrency: "CZK",
            securityToken: "must-not-leak",
            paymentInstrumentInfo: "must-not-leak",
          },
          {
            orderId: nexiOrderId("order#id"),
            operationId: nexiOperationId("refund-id"),
            channel: "BACKOFFICE",
            operationType: "REFUND",
            operationResult: "REFUNDED",
            operationTime: "2026-08-06 10:01:00.000",
            operationAmount: "1000",
            operationCurrency: "CZK",
            cancelledOperationId: "capture-id",
            customerInfo: { cardHolderName: "Must Not Leak" },
          },
        ],
      })
    );

    const result = await runWithService(
      Effect.gen(function* () {
        const nexi = yield* NexiService;
        return yield* nexi.getOrder({
          correlationId: nexiCorrelationId("correlation-id"),
          orderId: nexiOrderId("order#id"),
        });
      }),
      fetchMock
    );

    expect(result).toEqual({
      orderId: nexiOrderId("order#id"),
      amount: "5000",
      currency: "CZK",
      authorizedAmount: "5000",
      capturedAmount: "5000",
      lastOperationTime: "2026-08-06T08:01:00.000Z",
      lastOperationType: "REFUND",
      reportedStatus: {
        orderId: nexiOrderId("order#id"),
        authorizedAmount: "5000",
        capturedAmount: "5000",
        lastOperationTime: "2026-08-06 10:01:00.000",
        lastOperationType: "REFUND",
      },
      operations: [
        {
          orderId: nexiOrderId("order#id"),
          operationId: nexiOperationId("capture-id"),
          channel: "ECOMMERCE",
          operationType: "CAPTURE",
          operationResult: "EXECUTED",
          operationTime: "2026-08-06T08:00:00.000Z",
          amount: "5000",
          currency: "CZK",
        },
        {
          orderId: nexiOrderId("order#id"),
          operationId: nexiOperationId("refund-id"),
          channel: "BACKOFFICE",
          operationType: "REFUND",
          operationResult: "REFUNDED",
          operationTime: "2026-08-06T08:01:00.000Z",
          amount: "1000",
          currency: "CZK",
          cancelledOperationId: nexiOperationId("capture-id"),
        },
      ],
    });
    expect(JSON.stringify(result)).not.toContain("securityToken");
    expect(JSON.stringify(result)).not.toContain("customerInfo");
    expect(JSON.stringify(result)).not.toContain("paymentInstrumentInfo");
    expect(getUrl(firstFetchCall(fetchMock))).toBe(
      "https://nexi.example.test/api/phoenix-0.0/psp/api/v1/orders/order%23id"
    );
  });

  test("falls back to the response amount and the submitted order ID without an order status", async () => {
    const fetchMock = mockNexiFetch(
      Response.json({
        amount: { amount: "5000", currency: "CZK" },
        operations: [
          {
            operationId: nexiOperationId("operation-id"),
            operationAmount: "5000",
          },
          {},
        ],
      })
    );

    const result = await runWithService(
      Effect.gen(function* () {
        const nexi = yield* NexiService;
        return yield* nexi.getOrder({
          correlationId: nexiCorrelationId("correlation-id"),
          orderId: nexiOrderId("order-id"),
        });
      }),
      fetchMock
    );

    expect(result).toEqual({
      orderId: nexiOrderId("order-id"),
      amount: "5000",
      currency: "CZK",
      operations: [
        {
          orderId: nexiOrderId("order-id"),
          operationId: nexiOperationId("operation-id"),
          amount: "5000",
        },
        { orderId: nexiOrderId("order-id") },
      ],
    });
  });

  test("normalizes provider wall times without fractional seconds", async () => {
    const fetchMock = mockNexiFetch(
      Response.json({
        orderStatus: {
          lastOperationTime: "2026-08-06 10:01:00",
          order: {
            orderId: nexiOrderId("order-id"),
            amount: "5000",
            currency: "CZK",
          },
        },
        operations: [
          {
            orderId: nexiOrderId("order-id"),
            operationId: nexiOperationId("operation-id"),
            operationTime: "2026-08-06 10:00:00",
          },
        ],
      })
    );

    const result = await runWithService(
      Effect.gen(function* () {
        const nexi = yield* NexiService;
        return yield* nexi.getOrder({
          correlationId: nexiCorrelationId("correlation-id"),
          orderId: nexiOrderId("order-id"),
        });
      }),
      fetchMock
    );

    expect(result.lastOperationTime).toBe("2026-08-06T08:01:00.000Z");
    expect(result.operations[0]?.operationTime).toBe(
      "2026-08-06T08:00:00.000Z"
    );
  });

  test("lists sanitized operations", async () => {
    const fetchMock = mockNexiFetch(
      Response.json({
        operations: [
          {
            orderId: nexiOrderId("order-id"),
            operationId: nexiOperationId("operation-id"),
            channel: "BACKOFFICE",
            operationType: "REFUND",
            operationResult: "REFUNDED",
            operationTime: "2026-08-06T10:01:00Z",
            operationAmount: "1000",
            operationCurrency: "CZK",
            additionalData: { private: "must-not-leak" },
          },
        ],
      })
    );
    const result = await runWithService(
      Effect.gen(function* () {
        const nexi = yield* NexiService;
        return yield* nexi.listOperations({
          correlationId: nexiCorrelationId("correlation-id"),
          fromTime: "2026-08-01T00:00:00Z",
          toTime: "2026-08-07T00:00:00Z",
          maxRecords: 100,
          channel: "BACKOFFICE",
          operationType: "REFUND",
        });
      }),
      fetchMock
    );
    expect(result).toEqual([
      {
        orderId: nexiOrderId("order-id"),
        operationId: nexiOperationId("operation-id"),
        channel: "BACKOFFICE",
        operationType: "REFUND",
        operationResult: "REFUNDED",
        operationTime: "2026-08-06T10:01:00Z",
        amount: "1000",
        currency: "CZK",
      },
    ]);
    const url = new URL(getUrl(firstFetchCall(fetchMock)));
    expect(url.pathname).toBe("/api/phoenix-0.0/psp/api/v1/operations");
    expect(getHeader(firstFetchCall(fetchMock), "Correlation-Id")).toBe(
      "correlation-id"
    );
  });

  test("gets one sanitized operation by encoded ID", async () => {
    const fetchMock = mockNexiFetch(
      Response.json({
        orderId: nexiOrderId("order-id"),
        operationId: nexiOperationId("operation#id"),
        channel: "ECOMMERCE",
        operationType: "CAPTURE",
        operationResult: "EXECUTED",
        operationTime: "2026-08-06T10:00:00Z",
        operationAmount: "5000",
        operationCurrency: "CZK",
        securityToken: "must-not-leak",
      })
    );
    const result = await runWithService(
      Effect.gen(function* () {
        const nexi = yield* NexiService;
        return yield* nexi.getOperation({
          correlationId: nexiCorrelationId("correlation-id"),
          operationId: nexiOperationId("operation#id"),
        });
      }),
      fetchMock
    );
    expect(result).toEqual({
      orderId: nexiOrderId("order-id"),
      operationId: nexiOperationId("operation#id"),
      channel: "ECOMMERCE",
      operationType: "CAPTURE",
      operationResult: "EXECUTED",
      operationTime: "2026-08-06T10:00:00Z",
      amount: "5000",
      currency: "CZK",
    });
    expect(getUrl(firstFetchCall(fetchMock))).toBe(
      "https://nexi.example.test/api/phoenix-0.0/psp/api/v1/operations/operation%23id"
    );
  });

  test("lists orders with normalized winter timestamps without exposing customer fields", async () => {
    const fetchMock = mockNexiFetch(
      Response.json({
        orders: [
          {
            order: {
              orderId: nexiOrderId("order-id"),
              amount: "5000",
              currency: "CZK",
              customerInfo: { cardHolderName: "Must Not Leak" },
            },
            capturedAmount: "5000",
            lastOperationType: "CAPTURE",
            lastOperationTime: "2026-01-06 10:00:00.000",
          },
        ],
      })
    );
    const result = await runWithService(
      Effect.gen(function* () {
        const nexi = yield* NexiService;
        return yield* nexi.listOrders({
          correlationId: nexiCorrelationId("correlation-id"),
          maxRecords: 50,
        });
      }),
      fetchMock
    );
    expect(result).toEqual([
      {
        orderId: nexiOrderId("order-id"),
        amount: "5000",
        currency: "CZK",
        capturedAmount: "5000",
        lastOperationTime: "2026-01-06T09:00:00.000Z",
        lastOperationType: "CAPTURE",
        operations: [],
      },
    ]);
    expect(JSON.stringify(result)).not.toContain("customerInfo");
  });
});
