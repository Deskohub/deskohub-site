import { describe, expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import {
  Cause,
  Clock,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  Option,
  References,
  Schema,
} from "effect";
import {
  FetchHttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import { DotyposRuntimeConfig, DotyposRuntimeConfigSchema } from "../config";
import { DotyposCustomerIdSchema } from "../types";
import {
  DotyposAccessToken,
  DotyposGeneratedClient,
  dotyposEndpointFromRequest,
  toDotyposWireFailure,
} from "./api";
import { DotyposService } from "./service";

const request = HttpClientRequest.get("https://api.dotykacka.test/v2/x");
const response = (status: number) =>
  HttpClientResponse.fromWeb(request, new Response(null, { status }));

const fromAddressedRequest = (cause: unknown) =>
  toDotyposWireFailure(cause, { fromAccessToken: false });

describe("toDotyposWireFailure", () => {
  test.each([
    ["TransportError", new HttpClientError.TransportError({ request })],
    ["InvalidUrlError", new HttpClientError.InvalidUrlError({ request })],
  ])("reads an HTTP client %s as a transport failure", (_, reason) => {
    const error = new HttpClientError.HttpClientError({ reason });

    expect(
      toDotyposWireFailure(error, { fromAccessToken: true })
    ).toMatchObject({
      outcome: { kind: "transport" },
      fromAccessToken: true,
      cause: error,
    });
  });

  test("reads an HTTP status error with its provider error body", () => {
    const error = new HttpClientError.HttpClientError({
      reason: new HttpClientError.StatusCodeError({
        request,
        response: response(409),
        description: JSON.stringify({ error: "conflict", code: 409 }),
      }),
    });
    const providerError = {
      error: "conflict",
      errorDescription: undefined,
      code: 409,
    };

    expect(fromAddressedRequest(error)).toMatchObject({
      outcome: { kind: "status", status: 409, providerError },
      fromAccessToken: false,
      cause: providerError,
    });
  });

  test("reads an HTTP status error without a usable body by its status alone", () => {
    const failure = fromAddressedRequest(
      new HttpClientError.HttpClientError({
        reason: new HttpClientError.StatusCodeError({
          request,
          response: response(503),
          description: "Service Unavailable",
        }),
      })
    );

    expect(failure.outcome).toEqual({
      kind: "status",
      status: 503,
      providerError: undefined,
    });
    expect(failure.cause).toBeUndefined();
  });

  test("reads a generated client error by its response status and body", () => {
    expect(
      fromAddressedRequest({
        response: response(422),
        cause: { error_description: "missing field" },
      }).outcome
    ).toEqual({
      kind: "status",
      status: 422,
      providerError: {
        error: undefined,
        errorDescription: "missing field",
        code: undefined,
      },
    });
    expect(
      fromAddressedRequest({ response: response(500), cause: 42 }).outcome
    ).toEqual({ kind: "status", status: 500, providerError: undefined });
  });

  test.each([
    [
      "an aborted request",
      Object.assign(new Error("x"), { name: "AbortError" }),
    ],
    ["a failed fetch", new TypeError("fetch failed")],
    ["a refused connection", new Error("connect ECONNREFUSED 127.0.0.1:443")],
  ])("reads %s as a transport failure", (_, error) => {
    expect(fromAddressedRequest(error)).toMatchObject({
      outcome: { kind: "transport" },
      cause: error,
    });
  });

  test("reads a thrown provider error body by its code, or as a server error", () => {
    expect(
      fromAddressedRequest(JSON.stringify({ error: "denied", code: 403 }))
        .outcome
    ).toMatchObject({ kind: "status", status: 403 });
    expect(fromAddressedRequest({ error: "broken" }).outcome).toMatchObject({
      kind: "status",
      status: 500,
      providerError: { error: "broken" },
    });
  });

  test.each([
    ["an unrelated error", new Error("Something else")],
    ["text that is not an error body", "not json"],
    ["an empty error body", {}],
    ["nothing", undefined],
  ])("reads %s as unreadable", (_, error) => {
    expect(fromAddressedRequest(error)).toMatchObject({
      outcome: { kind: "unreadable" },
      fromAccessToken: false,
      cause: error,
    });
  });
});

type LogAnnotations = ReturnType<
  typeof References.CurrentLogAnnotations.defaultValue
>;

type CapturedRequestLog = {
  readonly level: string;
  readonly message: unknown;
  readonly annotations: LogAnnotations;
};

const dotyposConfig = Schema.decodeSync(DotyposRuntimeConfigSchema)({
  apiUrl: "https://api.dotykacka.test/v2",
  apiTimeout: 5_000,
  branchId: "branch-1",
  clientId: "client-id",
  clientSecret: "synthetic-client-secret",
  cloudId: "998877",
  employeeId: "employee-1",
  refreshToken: "synthetic-refresh-token-value",
  reservationTableIds: [],
});

const asFetch = (
  handler: (request: Request) => Response | Promise<Response>
): typeof globalThis.fetch =>
  Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) =>
      handler(input instanceof Request ? input : new Request(input, init)),
    { preconnect: globalThis.fetch.preconnect }
  );

const runObservingDotyposRequests = async <A, E>(
  effect: Effect.Effect<A, E, DotyposService>,
  fetchMock: typeof globalThis.fetch
) => {
  const logs: CapturedRequestLog[] = [];
  const logger = Logger.make((options) => {
    const parts = Array.isArray(options.message)
      ? options.message
      : [options.message];
    if (parts[0] !== "dotypos_http_request") return;
    logs.push({
      level: options.logLevel,
      message: options.message,
      annotations: {
        ...options.fiber.getRef(References.CurrentLogAnnotations),
      },
    });
  });

  const result = await Effect.runPromise(
    effect.pipe(
      Effect.provide(
        DotyposService.Live.pipe(
          Layer.provide(Layer.succeed(DotyposRuntimeConfig, dotyposConfig))
        )
      ),
      Effect.provideService(FetchHttpClient.Fetch, fetchMock),
      Effect.provide(Logger.layer([logger]))
    )
  );
  return { result, logs };
};

describe("dotyposEndpointFromRequest", () => {
  const apiUrl = "https://api.dotykacka.test/v2";

  test.each([
    ["https://api.dotykacka.test/v2/signin/token", "signin"],
    [
      "https://api.dotykacka.test/v2/clouds/123/reservations?filter=a",
      "reservations",
    ],
    [
      "https://api.dotykacka.test/v2/clouds/123/reservations/456",
      "reservation",
    ],
    ["https://api.dotykacka.test/v2/clouds/123/customers", "customers"],
    ["https://api.dotykacka.test/v2/clouds/123/customers/789", "customer"],
    ["https://api.dotykacka.test/v2/clouds/123/tables", "tables"],
    ["https://api.dotykacka.test/v2/clouds/123/tables/10", "table"],
    ["https://api.dotykacka.test/v2/clouds/123/products", "products"],
    ["https://api.dotykacka.test/v2/clouds/123/products/11", "product"],
    ["https://api.dotykacka.test/v2/clouds/123/categories", "categories"],
    ["https://api.dotykacka.test/v2/clouds/123/categories/12", "category"],
    [
      "https://api.dotykacka.test/v2/clouds/123/discount-groups",
      "discount-groups",
    ],
    [
      "https://api.dotykacka.test/v2/clouds/123/discount-groups/13",
      "discount-group",
    ],
    ["https://api.dotykacka.test/v2/clouds/123/unknown", "other"],
    ["https://api.dotykacka.test/v2/clouds/123/toString", "other"],
    ["https://api.dotykacka.test/v2/clouds/123/constructor", "other"],
    ["https://api.dotykacka.test/v2/clouds/123/__proto__", "other"],
    ["/clouds/123/tables", "tables"],
  ] as const)("maps %s to %s", (url, expected) => {
    expect(dotyposEndpointFromRequest(url, apiUrl)).toBe(expected);
  });

  test("falls back to other when apiUrl cannot be parsed", () => {
    expect(dotyposEndpointFromRequest("/signin/token", "not a url")).toBe(
      "other"
    );
  });
});

describe("Dotypos outbound request logging", () => {
  test("logs each request once with no personal data, tokens, record ids, or query values", async () => {
    const email = testEmailAddress("dotypos-log-privacy");
    const secretAccessToken = "synthetic-bearer-token-xyz";
    const customerId = "4455667788";
    const fetchMock = asFetch((req) => {
      const { pathname } = new URL(req.url);
      if (pathname === "/v2/signin/token") {
        return Response.json({ accessToken: secretAccessToken });
      }
      if (pathname === "/v2/clouds/998877/customers") {
        return Response.json({
          data: [
            {
              id: customerId,
              _cloudId: "998877",
              firstName: "Jana",
              lastName: "Nováková",
              email,
              phone: "+420777111222",
              points: "0",
              flags: "0",
              display: true,
              deleted: false,
            },
          ],
          nextPage: null,
        });
      }
      return new Response("Not found", { status: 404 });
    });

    const { logs } = await runObservingDotyposRequests(
      Effect.gen(function* () {
        const dotypos = yield* DotyposService;
        yield* dotypos.findCustomer({ firstName: "Jana", email });
        yield* dotypos.getCustomer(DotyposCustomerIdSchema.make(customerId));
      }).pipe(
        Effect.annotateLogs({
          customerEmail: email,
          event: "outer_event_must_not_override",
        })
      ),
      fetchMock
    );

    expect(logs).toHaveLength(3);
    expect(logs.map((entry) => entry.level)).toEqual(["Info", "Info", "Info"]);
    expect(logs.map((entry) => entry.annotations)).toEqual([
      {
        dotyposMethod: "POST",
        dotyposEndpoint: "signin",
        dotyposOutcome: "ok",
        httpStatus: 200,
        durationMs: expect.any(Number),
      },
      {
        dotyposMethod: "GET",
        dotyposEndpoint: "customers",
        dotyposOutcome: "ok",
        httpStatus: 200,
        durationMs: expect.any(Number),
      },
      {
        dotyposMethod: "GET",
        dotyposEndpoint: "customer",
        dotyposOutcome: "http_error",
        httpStatus: 404,
        durationMs: expect.any(Number),
      },
    ]);

    const serialized = JSON.stringify(logs);
    for (const forbidden of [
      email,
      "Jana",
      "Nováková",
      "+420777111222",
      secretAccessToken,
      dotyposConfig.refreshToken,
      dotyposConfig.clientSecret,
      dotyposConfig.cloudId,
      customerId,
      "filter",
      "outer_event_must_not_override",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  test("counts retries and logs HTTP 429 rate-limited answers as warnings", async () => {
    let tableAttempts = 0;
    const fetchMock = asFetch((req) => {
      const { pathname } = new URL(req.url);
      if (pathname === "/v2/signin/token") {
        return Response.json({ accessToken: "synthetic-access-token" });
      }
      if (pathname === "/v2/clouds/998877/tables") {
        tableAttempts += 1;
        if (tableAttempts <= 2) {
          return new Response("Too Many Requests", { status: 429 });
        }
        return Response.json({
          data: [{ id: "1", _cloudId: "998877", name: "Desk 1", seats: "1" }],
        });
      }
      return new Response("Not found", { status: 404 });
    });

    const { logs } = await runObservingDotyposRequests(
      Effect.flatMap(DotyposService, (dotypos) => dotypos.getTables()),
      fetchMock
    );

    expect(tableAttempts).toBe(3);
    // 1 sign-in + 2 rate-limited attempts + 1 successful retry = 4 logged requests.
    expect(logs).toHaveLength(4);
    expect(
      logs.map(({ level, annotations }) => ({
        level,
        endpoint: annotations.dotyposEndpoint,
        outcome: annotations.dotyposOutcome,
        httpStatus: annotations.httpStatus,
      }))
    ).toEqual([
      { level: "Info", endpoint: "signin", outcome: "ok", httpStatus: 200 },
      {
        level: "Warn",
        endpoint: "tables",
        outcome: "rate_limited",
        httpStatus: 429,
      },
      {
        level: "Warn",
        endpoint: "tables",
        outcome: "rate_limited",
        httpStatus: 429,
      },
      { level: "Info", endpoint: "tables", outcome: "ok", httpStatus: 200 },
    ]);
  });

  test("logs only the failed sign-in and not the unsent API request", async () => {
    const fetchMock = asFetch((req) => {
      const { pathname } = new URL(req.url);
      if (pathname === "/v2/signin/token") {
        return Response.json(
          { error: "unauthorized", code: 401 },
          { status: 401 }
        );
      }
      return new Response("Should not be called", { status: 500 });
    });

    const { result, logs } = await runObservingDotyposRequests(
      Effect.flatMap(DotyposService, (dotypos) =>
        dotypos.getTables().pipe(Effect.result)
      ),
      fetchMock
    );

    expect(result._tag).toBe("Failure");
    expect(logs).toHaveLength(1);
    expect(logs[0]?.annotations).toMatchObject({
      dotyposMethod: "POST",
      dotyposEndpoint: "signin",
      dotyposOutcome: "http_error",
      httpStatus: 401,
    });
  });

  test("logs transport errors and interrupted in-flight requests once", async () => {
    const transportFetch = asFetch((req) => {
      const { pathname } = new URL(req.url);
      if (pathname === "/v2/signin/token") {
        return Response.json({ accessToken: "synthetic-access-token" });
      }
      throw new TypeError("fetch failed");
    });

    const { result: transportResult, logs: transportLogs } =
      await runObservingDotyposRequests(
        Effect.flatMap(DotyposService, (dotypos) =>
          dotypos.listReservationsPage({ page: 1 }).pipe(Effect.result)
        ),
        transportFetch
      );

    expect(transportResult._tag).toBe("Failure");
    expect(transportLogs.map((entry) => entry.annotations)).toEqual([
      {
        dotyposMethod: "POST",
        dotyposEndpoint: "signin",
        dotyposOutcome: "ok",
        httpStatus: 200,
        durationMs: expect.any(Number),
      },
      {
        dotyposMethod: "GET",
        dotyposEndpoint: "reservations",
        dotyposOutcome: "transport_error",
        durationMs: expect.any(Number),
      },
    ]);

    const started = Deferred.makeUnsafe<void>();
    const hangingFetch = asFetch((req) => {
      const { pathname } = new URL(req.url);
      if (pathname === "/v2/signin/token") {
        return Response.json({ accessToken: "synthetic-access-token" });
      }
      Effect.runSync(Deferred.succeed(started, undefined));
      return new Promise<Response>(() => undefined);
    });

    const { logs: interruptedLogs } = await runObservingDotyposRequests(
      Effect.gen(function* () {
        const dotypos = yield* DotyposService;
        const fiber = yield* Effect.forkChild(
          dotypos.listReservationsPage({ page: 1 })
        );
        yield* Deferred.await(started);
        yield* Fiber.interrupt(fiber);
      }),
      hangingFetch
    );

    expect(interruptedLogs.map((entry) => entry.annotations)).toEqual([
      {
        dotyposMethod: "POST",
        dotyposEndpoint: "signin",
        dotyposOutcome: "ok",
        httpStatus: 200,
        durationMs: expect.any(Number),
      },
      {
        dotyposMethod: "GET",
        dotyposEndpoint: "reservations",
        dotyposOutcome: "interrupted",
        durationMs: expect.any(Number),
      },
    ]);
  });

  test("does not break a successful Dotypos call when a logger throws", async () => {
    const email = testEmailAddress("dotypos-throwing-logger-success");
    const customerId = "4455667789";
    let loggerThrows = 0;
    const throwingLogger = Logger.make(() => {
      loggerThrows += 1;
      throw new Error("logger sink crashed on success");
    });
    const fetchMock = asFetch((req) => {
      const { pathname } = new URL(req.url);
      if (pathname === "/v2/signin/token") {
        return Response.json({ accessToken: "synthetic-access-token" });
      }
      if (pathname === `/v2/clouds/998877/customers/${customerId}`) {
        return Response.json({
          id: customerId,
          _cloudId: "998877",
          firstName: "Petr",
          lastName: "Svoboda",
          email,
          points: "0",
          flags: "0",
          display: true,
          deleted: false,
        });
      }
      return new Response("Not found", { status: 404 });
    });

    const exit = await Effect.runPromiseExit(
      Effect.flatMap(DotyposService, (dotypos) =>
        dotypos.getCustomer(DotyposCustomerIdSchema.make(customerId))
      ).pipe(
        Effect.provide(
          DotyposService.Live.pipe(
            Layer.provide(Layer.succeed(DotyposRuntimeConfig, dotyposConfig))
          )
        ),
        Effect.provideService(FetchHttpClient.Fetch, fetchMock),
        Effect.provide(Logger.layer([throwingLogger]))
      )
    );

    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(Option.isSome(exit.value)).toBe(true);
      if (Option.isSome(exit.value)) {
        expect(exit.value.value.id).toBe(
          DotyposCustomerIdSchema.make(customerId)
        );
      }
    }
    expect(loggerThrows).toBe(2);
  });

  test("preserves a typed Dotypos failure without defects when a logger throws", async () => {
    let loggerThrows = 0;
    const throwingLogger = Logger.make((options) => {
      const annotations = options.fiber.getRef(
        References.CurrentLogAnnotations
      );
      if (annotations.dotyposEndpoint === "reservations") {
        loggerThrows += 1;
        throw new Error("logger sink crashed on failure");
      }
    });
    const fetchMock = asFetch((req) => {
      const { pathname } = new URL(req.url);
      if (pathname === "/v2/signin/token") {
        return Response.json({ accessToken: "synthetic-access-token" });
      }
      throw new TypeError("fetch failed");
    });

    const exit = await Effect.runPromiseExit(
      Effect.flatMap(DotyposService, (dotypos) =>
        dotypos.listReservationsPage({ page: 1 })
      ).pipe(
        Effect.provide(
          DotyposService.Live.pipe(
            Layer.provide(Layer.succeed(DotyposRuntimeConfig, dotyposConfig))
          )
        ),
        Effect.provideService(FetchHttpClient.Fetch, fetchMock),
        Effect.provide(Logger.layer([throwingLogger]))
      )
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Cause.hasDies(exit.cause)).toBe(false);
      const error = Cause.findErrorOption(exit.cause);
      expect(Option.isSome(error)).toBe(true);
      if (Option.isSome(error)) {
        expect(error.value._tag).toBe("DotyposUnavailable");
      }
    }
    expect(loggerThrows).toBe(1);
  });

  test("preserves interruption without defects when a logger throws", async () => {
    let loggerThrows = 0;
    const throwingLogger = Logger.make((options) => {
      const annotations = options.fiber.getRef(
        References.CurrentLogAnnotations
      );
      if (annotations.dotyposOutcome === "interrupted") {
        loggerThrows += 1;
        throw new Error("logger sink crashed on interrupt");
      }
    });
    const started = Deferred.makeUnsafe<void>();
    const hangingFetch = asFetch((req) => {
      const { pathname } = new URL(req.url);
      if (pathname === "/v2/signin/token") {
        return Response.json({ accessToken: "synthetic-access-token" });
      }
      Effect.runSync(Deferred.succeed(started, undefined));
      return new Promise<Response>(() => undefined);
    });

    const interruptedExit = await Effect.runPromise(
      Effect.gen(function* () {
        const { client } = yield* DotyposGeneratedClient;
        const fiber = yield* Effect.forkChild(
          client.listReservations(dotyposConfig.cloudId, {
            params: { page: 1 },
          })
        );
        yield* Deferred.await(started);
        yield* Fiber.interrupt(fiber);
        return yield* Fiber.await(fiber);
      }).pipe(
        Effect.provide(
          DotyposGeneratedClient.Default.pipe(
            Layer.provide(DotyposAccessToken.Default),
            Layer.provide(FetchHttpClient.layer),
            Layer.provide(Layer.succeed(DotyposRuntimeConfig, dotyposConfig))
          )
        ),
        Effect.provideService(FetchHttpClient.Fetch, hangingFetch),
        Effect.provide(Logger.layer([throwingLogger]))
      )
    );

    expect(Exit.isFailure(interruptedExit)).toBe(true);
    if (Exit.isFailure(interruptedExit)) {
      expect(Cause.hasInterruptsOnly(interruptedExit.cause)).toBe(true);
      expect(Cause.hasDies(interruptedExit.cause)).toBe(false);
    }
    expect(loggerThrows).toBe(1);
  });

  test("does not break a Dotypos call when the clock throws while timing the request", async () => {
    const email = testEmailAddress("dotypos-broken-clock");
    const customerId = "4455667790";
    const logs: CapturedRequestLog[] = [];
    const logger = Logger.make((options) => {
      const parts = Array.isArray(options.message)
        ? options.message
        : [options.message];
      if (parts[0] !== "dotypos_http_request") return;
      logs.push({
        level: options.logLevel,
        message: options.message,
        annotations: {
          ...options.fiber.getRef(References.CurrentLogAnnotations),
        },
      });
    });
    const brokenClock: Clock.Clock = {
      currentTimeMillisUnsafe: () => Date.now(),
      currentTimeMillis: Effect.die(new Error("clock broken")),
      currentTimeNanosUnsafe: () => 0n,
      currentTimeNanos: Effect.succeed(0n),
      monotonicTimeNanosUnsafe: () => 0n,
      monotonicTimeNanos: Effect.succeed(0n),
      sleep: () => Effect.never,
    };
    const fetchMock = asFetch((req) => {
      const { pathname } = new URL(req.url);
      if (pathname === "/v2/signin/token") {
        return Response.json({ accessToken: "synthetic-access-token" });
      }
      if (pathname === `/v2/clouds/998877/customers/${customerId}`) {
        return Response.json({
          id: customerId,
          _cloudId: "998877",
          firstName: "Eva",
          lastName: "Dvořáková",
          email,
          points: "0",
          flags: "0",
          display: true,
          deleted: false,
        });
      }
      return new Response("Not found", { status: 404 });
    });

    const exit = await Effect.runPromiseExit(
      Effect.flatMap(DotyposService, (dotypos) =>
        dotypos.getCustomer(DotyposCustomerIdSchema.make(customerId))
      ).pipe(
        Effect.provide(
          DotyposService.Live.pipe(
            Layer.provide(Layer.succeed(DotyposRuntimeConfig, dotyposConfig))
          )
        ),
        Effect.provideService(FetchHttpClient.Fetch, fetchMock),
        Effect.provideService(Clock.Clock, brokenClock),
        Effect.provide(Logger.layer([logger]))
      )
    );

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(logs.map((entry) => entry.annotations)).toEqual([
      {
        dotyposMethod: "POST",
        dotyposEndpoint: "signin",
        dotyposOutcome: "ok",
        httpStatus: 200,
      },
      {
        dotyposMethod: "GET",
        dotyposEndpoint: "customer",
        dotyposOutcome: "ok",
        httpStatus: 200,
      },
    ]);
  });
});
