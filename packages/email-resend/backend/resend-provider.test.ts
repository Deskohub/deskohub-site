import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { createHash } from "node:crypto";
import {
  continuesEmailChain,
  EmailServiceError,
  emailRequestFingerprint,
} from "@deskohub/email";
import { testEmailAddress } from "@deskohub/test-email";
import {
  ConfigProvider,
  Duration,
  Effect,
  type Exit,
  Fiber,
  Logger,
  Predicate,
  Random,
  Redacted,
  Tracer,
} from "effect";
import { TestClock } from "effect/testing";
import type {
  CreateBatchOptions,
  CreateBatchRequestOptions,
  CreateEmailOptions,
  CreateEmailRequestOptions,
} from "resend";

const adaAddress = testEmailAddress("ada");
const deskohubAddress = testEmailAddress("deskohub");

type SendResponse =
  | { readonly data: { readonly id: string }; readonly error?: never }
  | {
      readonly data?: never;
      readonly error: {
        readonly message: string;
        readonly statusCode?: number;
        readonly name?: string;
      };
    }
  | { readonly data?: never; readonly error: UnclassifiedRefusal };
/** Refusal bodies without a status, including malformed ones. */
type UnclassifiedRefusal =
  | string
  | { readonly message?: string | number; readonly error?: string | number };
type SendImplementation = (
  payload: CreateEmailOptions,
  options?: CreateEmailRequestOptions
) => Promise<SendResponse>;
type BatchSendResponse =
  | {
      readonly data: { readonly data: readonly { readonly id: string }[] };
      readonly error?: never;
    }
  | {
      readonly data?: null;
      readonly error: {
        readonly message: string;
        readonly statusCode?: number;
      };
    };
type BatchSendImplementation = (
  payload: CreateBatchOptions,
  options?: CreateBatchRequestOptions
) => Promise<BatchSendResponse>;
let send = mock<SendImplementation>(async () => ({
  data: { id: "resend-id" },
}));
let batchSend = mock<BatchSendImplementation>(async () => ({
  data: { data: [] },
}));

const { Resend: RealResend } = await import("resend");

mock.module("resend", () => ({
  Resend: class {
    baseUrl = "https://resend.synthetic.invalid";
    userAgent = "resend-node:synthetic-test";
    emails = { send };
    batch = { send: batchSend };
    webhooks;
    constructor(apiKey?: string) {
      this.webhooks = new RealResend(apiKey).webhooks;
    }
  },
}));

const {
  deploymentResendRequestTimeouts,
  makeResendEmailAttempt,
  makeResendEmailProvider,
  resendIdempotencyMismatchCode,
  resendRequestTimeouts,
} = await import("./resend-provider");

beforeEach(() => {
  send = mock<SendImplementation>(async () => ({
    data: { id: "resend-id" },
  }));
  batchSend = mock<BatchSendImplementation>(async () => ({
    data: { data: [] },
  }));
});

/** The Resend provider with the request timeouts of the test's deployment. */
const resendProvider = deploymentResendRequestTimeouts.pipe(
  Effect.map((timeouts) =>
    makeResendEmailProvider({ apiKey: "api-key", timeouts })
  )
);

/** Runs `effect` on the TestClock with `env` as its configuration. */
const runProvider = <A, E>(
  effect: Effect.Effect<A, E>,
  env: Record<string, string> = {}
) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(TestClock.layer()),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown(env)
      )
    )
  );

/**
 * The send budget is four 30-second attempts plus up to 8.4 seconds of
 * backoff.
 */
const longestSendMillis = 128_400;

/**
 * Waits for a forked request, advancing the TestClock through every attempt
 * timeout and retry backoff, and fails a request that outlives the longest
 * send.
 */
const finish = <A, E>(fiber: Fiber.Fiber<A, E>) =>
  Effect.gen(function* () {
    let elapsed = 0;
    while (fiber.pollUnsafe() === undefined && elapsed < longestSendMillis) {
      const step = Math.min(1000, longestSendMillis - elapsed);
      yield* TestClock.adjust(Duration.millis(step));
      elapsed += step;
    }
    if (fiber.pollUnsafe() === undefined) {
      return yield* Effect.die("The request outlived the longest send");
    }
    return yield* Fiber.join(fiber);
  });

/** Runs a request to its result on the TestClock. */
const settle = <A, E>(request: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    return yield* finish(yield* request.pipe(Effect.result, Effect.forkChild));
  });

const message = {
  from: { email: deskohubAddress },
  to: { email: adaAddress },
  subject: "Hello",
  html: "<p>Hello</p>",
};
const batchMessages = [
  message,
  {
    ...message,
    to: { email: testEmailAddress("grace") },
    subject: "Second email",
  },
];

describe("single durable Resend attempt", () => {
  const prepare = (apiKey = "synthetic-api-key") =>
    makeResendEmailAttempt({
      apiKey,
      timeouts: resendRequestTimeouts.production,
    });
  const invitation = {
    ...message,
    idempotencyKey: "invitee-notice-id",
    replyTo: { email: deskohubAddress },
    metadata: { source: "synthetic-invitation" },
  };

  let providerFetch: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;
  beforeEach(() => {
    providerFetch = spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ id: "resend-id" })
    );
  });
  afterEach(() => providerFetch.mockRestore());

  test("a guarded replay cannot dispatch after the effective Resend credential changes", async () => {
    providerFetch.mockResolvedValue(
      Response.json({ data: [{ id: "resend-id" }] })
    );
    let pinned: string | undefined;
    const refused = new EmailServiceError("Guarded request changed");
    const options = {
      idempotencyKey: "same-guarded-key",
      beforeRequest: (fingerprint: string) =>
        Effect.suspend(() => {
          pinned ??= fingerprint;
          return fingerprint === pinned ? Effect.void : Effect.fail(refused);
        }),
    };

    const error = await runProvider(
      Effect.gen(function* () {
        const original = yield* resendProvider;
        yield* original.sendBatch([message], options);
        const timeouts = yield* deploymentResendRequestTimeouts;
        const rotated = makeResendEmailProvider({
          apiKey: "rotated-test-key",
          timeouts,
        });
        return yield* rotated.sendBatch([message], options).pipe(Effect.flip);
      })
    );

    expect(error).toBe(refused);
    expect(providerFetch).toHaveBeenCalledTimes(1);
    const [url, request] = providerFetch.mock.calls[0] ?? [];
    const headers = new Headers(request?.headers);
    headers.delete("Authorization");
    expect(pinned).toBe(
      emailRequestFingerprint(
        ["resend", "POST", url, [...headers], request?.body],
        "api-key"
      )
    );
  });

  test("identifies the exact POST body, provider credential and idempotency key", async () => {
    const request = prepare()(invitation);
    await Effect.runPromise(request.send);
    expect(providerFetch).toHaveBeenCalledTimes(1);
    const [url, options] = providerFetch.mock.calls[0] ?? [];
    const identity = Redacted.value(request.identity);
    const headers = new Headers(options?.headers);
    expect(url).toBe("https://resend.synthetic.invalid/emails");
    expect(options).toMatchObject({ method: "POST", redirect: "error" });
    expect(headers.get("Idempotency-Key")).toBe(invitation.idempotencyKey);
    expect(JSON.parse(identity)).toEqual([url, [...headers], options?.body]);
    expect(JSON.parse(String(options?.body))).toMatchObject({
      reply_to: deskohubAddress,
    });
    expect(Redacted.value(prepare()(invitation).identity)).toBe(identity);
    expect(
      Redacted.value(
        prepare()({ ...invitation, html: "<p>Changed</p>" }).identity
      )
    ).not.toBe(identity);
    expect(
      Redacted.value(prepare("rotated-synthetic-key")(invitation).identity)
    ).not.toBe(identity);
  });

  test.each([
    [429, undefined, "EmailServiceError", "provider", "http-429"],
    [408, undefined, "NetworkError", "unknown-outcome", "http-408"],
    [
      409,
      "concurrent_idempotent_requests",
      "NetworkError",
      "unknown-outcome",
      "http-409",
    ],
    [
      409,
      "invalid_idempotent_request",
      "NetworkError",
      "unknown-outcome",
      resendIdempotencyMismatchCode,
    ],
    [503, undefined, "NetworkError", "unknown-outcome", "http-503"],
  ])(
    "classifies HTTP %s (%s) and makes a single call",
    async (status, name, tag, failureKind, code) => {
      providerFetch.mockResolvedValue(
        Response.json(
          { name, message: "Synthetic provider response" },
          { status }
        )
      );
      const outcome = await Effect.runPromise(
        Effect.result(prepare()(invitation).send)
      );
      expect(outcome).toMatchObject({
        _tag: "Failure",
        failure: { _tag: tag, failureKind, code },
      });
      expect(providerFetch).toHaveBeenCalledTimes(1);
    }
  );

  test("treats an unconfirmed transport failure as uncertain without logging its details", async () => {
    providerFetch.mockRejectedValue(
      new Error("Synthetic private request details")
    );
    const messages: unknown[] = [];
    const logger = Logger.make(({ message }) => {
      messages.push(message);
    });
    const outcome = await Effect.runPromise(
      prepare()(invitation).send.pipe(
        Effect.result,
        Effect.provide(Logger.layer([logger]))
      )
    );
    expect(outcome).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "NetworkError",
        failureKind: "unknown-outcome",
        code: "transport",
      },
    });
    if (outcome._tag === "Failure")
      expect(outcome.failure.cause).toBeUndefined();
    expect(messages).toHaveLength(1);
    expect(JSON.stringify(messages)).not.toContain(
      "Synthetic private request details"
    );
    expect(providerFetch).toHaveBeenCalledTimes(1);
  });

  test("refuses to dispatch without an idempotency key", async () => {
    const outcome = await Effect.runPromise(
      Effect.result(prepare()({ ...invitation, idempotencyKey: "" }).send)
    );
    expect(outcome).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "EmailServiceError",
        code: "resend-missing-idempotency-key",
      },
    });
    expect(providerFetch).not.toHaveBeenCalled();
  });
});

describe("ResendEmailProvider", () => {
  const refusal =
    (
      statusCode: number,
      errorMessage = "Refused",
      name?: string
    ): SendImplementation =>
    async () => ({
      error: { statusCode, message: errorMessage, ...(name && { name }) },
    });
  const unclassifiedRefusal =
    (error: UnclassifiedRefusal): SendImplementation =>
    async () => ({ error });
  const accepted: SendImplementation = async () => ({
    data: { id: "resend-id" },
  });
  const acceptedWithoutId: SendImplementation = async () => ({
    data: { id: "" },
  });

  for (const row of [
    {
      name: "429 quota or rate limit",
      respond: refusal(429),
      tag: "EmailServiceError",
      failureKind: "provider",
      code: "http-429",
      attempts: 1,
      continuesChain: true,
    },
    {
      name: "401 key refusal",
      respond: refusal(401),
      tag: "EmailServiceError",
      failureKind: "provider",
      code: "http-401",
      attempts: 1,
      continuesChain: true,
    },
    {
      name: "403 scope refusal",
      respond: refusal(403),
      tag: "EmailServiceError",
      failureKind: "provider",
      code: "http-403",
      attempts: 1,
      continuesChain: true,
    },
    {
      name: "404 missing resource",
      respond: refusal(404),
      tag: "EmailServiceError",
      failureKind: "provider",
      code: "http-404",
      attempts: 1,
      continuesChain: true,
    },
    {
      name: "409 idempotency key in use",
      respond: refusal(409),
      tag: "NetworkError",
      failureKind: "unknown-outcome",
      code: "http-409",
      attempts: 4,
      continuesChain: false,
    },
    {
      name: "409 idempotency key reused with other content",
      respond: refusal(409, "Refused", "invalid_idempotent_request"),
      tag: "NetworkError",
      failureKind: "unknown-outcome",
      code: resendIdempotencyMismatchCode,
      attempts: 1,
      continuesChain: false,
    },
    {
      name: "400 validation refusal",
      respond: refusal(400),
      tag: "EmailServiceError",
      failureKind: "message",
      code: "http-400",
      attempts: 1,
      continuesChain: false,
    },
    {
      name: "422 validation refusal",
      respond: refusal(422),
      tag: "EmailServiceError",
      failureKind: "message",
      code: "http-422",
      attempts: 1,
      continuesChain: false,
    },
    {
      name: "5xx server failure",
      respond: refusal(503),
      tag: "NetworkError",
      failureKind: undefined,
      code: "http-503",
      attempts: 4,
      continuesChain: true,
    },
    {
      name: "unauthorized refusal without a status",
      respond: unclassifiedRefusal({ message: "Invalid API key" }),
      tag: "EmailServiceError",
      failureKind: "provider",
      code: "resend-unauthorized",
      attempts: 1,
      continuesChain: true,
    },
    {
      name: "invalid request without a status",
      respond: unclassifiedRefusal({ message: "Invalid recipient" }),
      tag: "EmailServiceError",
      failureKind: "message",
      code: "resend-invalid",
      attempts: 1,
      continuesChain: false,
    },
    {
      name: "server failure without a status",
      respond: unclassifiedRefusal({ message: "Upstream unavailable" }),
      tag: "NetworkError",
      failureKind: undefined,
      code: "resend-server",
      attempts: 4,
      continuesChain: true,
    },
    {
      name: "transport failure",
      respond: async () => {
        throw new Error("network down");
      },
      tag: "NetworkError",
      failureKind: undefined,
      code: "transport",
      attempts: 4,
      continuesChain: true,
    },
    {
      name: "stalled request",
      respond: () => new Promise(() => {}),
      tag: "NetworkError",
      failureKind: undefined,
      code: "timeout",
      attempts: 4,
      continuesChain: true,
    },
    {
      name: "accepted response without a valid delivery ID",
      respond: async () => ({ data: { id: "" } }),
      tag: "NetworkError",
      failureKind: "unknown-outcome",
      code: "invalid-response",
      attempts: 4,
      continuesChain: false,
    },
  ] as const satisfies readonly {
    readonly name: string;
    readonly respond: SendImplementation;
    readonly tag: "EmailServiceError" | "NetworkError";
    readonly failureKind:
      | "provider"
      | "message"
      | "unknown-outcome"
      | undefined;
    readonly code: string;
    readonly attempts: 1 | 4;
    readonly continuesChain: boolean;
  }[]) {
    test(`classifies a ${row.name} and sends it ${row.attempts} time(s) under one key`, async () => {
      send = mock<SendImplementation>(row.respond);

      const result = await runProvider(
        Effect.gen(function* () {
          const provider = yield* resendProvider;
          return yield* settle(
            provider.send({ ...message, idempotencyKey: "delivery-key" })
          );
        })
      );

      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: row.tag, code: row.code },
      });
      if (result._tag === "Failure") {
        expect(result.failure.failureKind).toBe(row.failureKind);
        expect(continuesEmailChain(result.failure)).toBe(row.continuesChain);
      }
      expect(send).toHaveBeenCalledTimes(row.attempts);
      expect(
        send.mock.calls.map(([, options]) => options?.idempotencyKey)
      ).toEqual(Array(row.attempts).fill("delivery-key"));
    });
  }

  test("classifies an error without a status code by its message, then its error code", async () => {
    const providerRefusal = {
      _tag: "EmailServiceError",
      failureKind: "provider",
      code: "resend-unauthorized",
    } as const;
    const messageRefusal = {
      _tag: "EmailServiceError",
      failureKind: "message",
      code: "resend-invalid",
    } as const;
    const serverFailure = { _tag: "NetworkError", code: "resend-server" };

    for (const [error, expected, attempts] of [
      [{ message: "Unauthorized" }, providerRefusal, 1],
      [{ message: "Forbidden" }, providerRefusal, 1],
      [{ message: "The domain is not verified" }, providerRefusal, 1],
      [{ message: "Bad request" }, messageRefusal, 1],
      [{ error: "invalid_api_key" }, messageRefusal, 1],
      [
        { message: 42, error: "restricted_api_key forbidden" },
        providerRefusal,
        1,
      ],
      [{ message: "Rate limited", error: "invalid_request" }, serverFailure, 4],
      [{ error: 42 }, serverFailure, 4],
      ["Forbidden", serverFailure, 4],
    ] as const) {
      send = mock<SendImplementation>(unclassifiedRefusal(error));
      const result = await runProvider(
        Effect.gen(function* () {
          const provider = yield* resendProvider;
          return yield* settle(provider.send(message));
        })
      );

      expect(result).toMatchObject({ _tag: "Failure", failure: expected });
      expect(send).toHaveBeenCalledTimes(attempts);
    }
  });

  test("sends no Resend tags for a message without categories or string metadata", async () => {
    await runProvider(
      Effect.gen(function* () {
        const provider = yield* resendProvider;
        yield* provider.send({ ...message, metadata: { attempt: 1 } });
      })
    );

    expect(send.mock.calls[0]?.[0]?.tags).toBeUndefined();
  });

  for (const [host, env, single, batch] of [
    [
      "the production backend",
      { WORKSPACE_DEPLOYMENT_STAGE: "production" },
      "5 seconds",
      "10 seconds",
    ],
    [
      "a preview backend, whatever VERCEL_ENV says",
      { WORKSPACE_DEPLOYMENT_STAGE: "preview", VERCEL_ENV: "production" },
      "30 seconds",
      "30 seconds",
    ],
    [
      "production on Vercel",
      { VERCEL_ENV: "production" },
      "5 seconds",
      "10 seconds",
    ],
    ["a Vercel preview", { VERCEL_ENV: "preview" }, "30 seconds", "30 seconds"],
    ["an unnamed deployment", {}, "30 seconds", "30 seconds"],
  ] as const) {
    test(`times out each stalled attempt after ${single} (batch ${batch}) on ${host}`, async () => {
      const sendSignals: AbortSignal[] = [];
      const batchSignals: AbortSignal[] = [];
      send = mock<SendImplementation>((_, options) => {
        if (options?.signal) sendSignals.push(options.signal);
        return new Promise(() => {});
      });
      batchSend = mock<BatchSendImplementation>((_, options) => {
        if (options?.signal) batchSignals.push(options.signal);
        return new Promise(() => {});
      });

      /** Whether the first attempt is aborted just before and at `timeout`. */
      const abortsAround = (signals: AbortSignal[], timeout: Duration.Input) =>
        Effect.gen(function* () {
          yield* TestClock.adjust(
            Duration.subtract(
              Duration.fromInputUnsafe(timeout),
              Duration.millis(1)
            )
          );
          const before = signals[0]?.aborted;
          yield* TestClock.adjust("1 millis");
          return { before, at: signals[0]?.aborted };
        });

      const outcome = await runProvider(
        Effect.gen(function* () {
          const provider = yield* resendProvider;
          const sending = yield* provider
            .send(message)
            .pipe(Effect.result, Effect.forkChild);
          const sendAborts = yield* abortsAround(sendSignals, single);
          const sent = yield* finish(sending);
          const batching = yield* provider
            .sendBatch(batchMessages, { idempotencyKey: "stalled" })
            .pipe(Effect.result, Effect.forkChild);
          const batchAborts = yield* abortsAround(batchSignals, batch);
          const sentBatch = yield* finish(batching);
          return { sent, sendAborts, sentBatch, batchAborts };
        }),
        env
      );

      expect(outcome.sendAborts).toEqual({ before: false, at: true });
      expect(outcome.batchAborts).toEqual({ before: false, at: true });
      expect(send).toHaveBeenCalledTimes(4);
      expect(batchSend).toHaveBeenCalledTimes(1);
      for (const result of [outcome.sent, outcome.sentBatch]) {
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "NetworkError", code: "timeout" },
        });
      }
    });
  }

  test("aborts every stalled attempt within the send budget under maximal backoff", async () => {
    const sendSignals: (AbortSignal | undefined)[] = [];
    const batchSignals: (AbortSignal | undefined)[] = [];
    send = mock<SendImplementation>((_, options) => {
      sendSignals.push(options?.signal);
      return new Promise(() => {});
    });
    batchSend = mock<BatchSendImplementation>((_, options) => {
      batchSignals.push(options?.signal);
      return new Promise(() => {});
    });

    await runProvider(
      Effect.gen(function* () {
        const provider = yield* resendProvider;
        yield* settle(provider.send(message));
        yield* settle(
          provider.sendBatch(batchMessages, { idempotencyKey: "stalled" })
        );
      }).pipe(
        Effect.provideService(Random.Random, {
          nextDoubleUnsafe: () => 1,
          nextIntUnsafe: () => 0,
        })
      )
    );

    expect(sendSignals).toHaveLength(4);
    expect(batchSignals).toHaveLength(1);
    for (const signal of [...sendSignals, ...batchSignals]) {
      expect(signal?.aborted).toBe(true);
    }
  });

  test("forwards a key within Resend's limit and hashes a longer one whole", async () => {
    const longKey = `${"k".repeat(256)}-fallback`;
    const longRouteKey = `${"k".repeat(256)}-route`;
    const sha256 = (key: string) =>
      `sha256-${createHash("sha256").update(key).digest("hex")}`;

    await runProvider(
      Effect.gen(function* () {
        const provider = yield* resendProvider;
        for (const idempotencyKey of [
          "invoice-resend-attempt-2",
          "k".repeat(256),
          longKey,
          longRouteKey,
          undefined,
        ]) {
          yield* provider.send({ ...message, idempotencyKey });
        }
        yield* provider
          .sendBatch(batchMessages, { idempotencyKey: longKey })
          .pipe(Effect.result);
      })
    );

    const sentKeys = send.mock.calls.map(
      ([, options]) => options?.idempotencyKey
    );
    expect(sentKeys).toEqual([
      "invoice-resend-attempt-2",
      "k".repeat(256),
      sha256(longKey),
      sha256(longRouteKey),
      undefined,
    ]);
    expect(sentKeys[2]).toMatch(/^sha256-[0-9a-f]{64}$/);
    expect(sentKeys[2]).not.toBe(sentKeys[3]);
    expect(batchSend.mock.calls[0]?.[1]?.idempotencyKey).toBe(sha256(longKey));
  });

  for (const row of [
    {
      name: "a 409 then a 429",
      responses: [refusal(409), refusal(429)],
      expected: {
        _tag: "Failure",
        failure: {
          _tag: "NetworkError",
          failureKind: "unknown-outcome",
          code: "http-429",
        },
      },
      attempts: 2,
    },
    {
      name: "an accepted response without a delivery ID then a 429",
      responses: [acceptedWithoutId, refusal(429)],
      expected: {
        _tag: "Failure",
        failure: {
          _tag: "NetworkError",
          failureKind: "unknown-outcome",
          code: "http-429",
        },
      },
      attempts: 2,
    },
    {
      name: "a 409 then persistent 503s",
      responses: [refusal(409), refusal(503)],
      expected: {
        _tag: "Failure",
        failure: {
          _tag: "NetworkError",
          failureKind: "unknown-outcome",
          code: "http-503",
        },
      },
      attempts: 4,
    },
    {
      name: "a 409 then a success",
      responses: [refusal(409), accepted],
      expected: {
        _tag: "Success",
        success: { id: "resend-id", status: "sent", provider: "resend" },
      },
      attempts: 2,
    },
    {
      name: "a 503 then a 429",
      responses: [refusal(503), refusal(429)],
      expected: {
        _tag: "Failure",
        failure: {
          _tag: "EmailServiceError",
          failureKind: "provider",
          code: "http-429",
        },
      },
      attempts: 2,
    },
  ]) {
    test(`keeps a send's outcome after ${row.name}`, async () => {
      send = mock<SendImplementation>((payload, options) => {
        const respond =
          row.responses[send.mock.calls.length - 1] ?? row.responses.at(-1);
        return respond?.(payload, options) ?? accepted(payload, options);
      });

      const result = await runProvider(
        Effect.gen(function* () {
          const provider = yield* resendProvider;
          return yield* settle(provider.send(message));
        })
      );

      expect(result).toMatchObject(row.expected);
      expect(send).toHaveBeenCalledTimes(row.attempts);
    });
  }

  test("sends a batch with its idempotency key and returns IDs in order", async () => {
    batchSend = mock<BatchSendImplementation>(async () => ({
      data: { data: [{ id: "batch-id-1" }, { id: "batch-id-2" }] },
    }));

    const results = await runProvider(
      Effect.gen(function* () {
        const provider = yield* resendProvider;
        return yield* provider.sendBatch(batchMessages, {
          idempotencyKey: "campaign-batch-key",
        });
      })
    );

    expect(batchSend).toHaveBeenCalledTimes(1);
    const [payload, options] = batchSend.mock.calls[0] ?? [];
    expect(payload).toHaveLength(batchMessages.length);
    expect(options).toEqual({
      idempotencyKey: "campaign-batch-key",
      signal: expect.any(AbortSignal),
    });
    expect(results).toMatchObject([
      { id: "batch-id-1", status: "sent", provider: "resend" },
      { id: "batch-id-2", status: "sent", provider: "resend" },
    ]);
  });

  test("classifies batch refusals and sends each batch once", async () => {
    for (const [statusCode, errorMessage, expected] of [
      [
        400,
        "Batch request failed",
        {
          _tag: "EmailServiceError",
          failureKind: "message",
          code: "http-400",
          definitivelyUnsent: true,
        },
      ],
      [
        422,
        "Invalid recipient",
        { _tag: "EmailServiceError", failureKind: "message", code: "http-422" },
      ],
      [
        429,
        "Too many requests",
        {
          _tag: "EmailServiceError",
          failureKind: "provider",
          code: "http-429",
        },
      ],
      // A reused key: an earlier request under it may have been delivered.
      [
        409,
        "Invalid idempotent request",
        {
          _tag: "NetworkError",
          failureKind: "unknown-outcome",
          code: "http-409",
        },
      ],
      [
        500,
        "Invalid upstream response",
        { _tag: "NetworkError", code: "http-500" },
      ],
    ] as const) {
      batchSend = mock<BatchSendImplementation>(async () => ({
        error: { statusCode, message: errorMessage },
      }));

      const result = await runProvider(
        Effect.gen(function* () {
          const provider = yield* resendProvider;
          return yield* settle(
            provider.sendBatch(batchMessages, {
              idempotencyKey: "campaign-batch-key",
            })
          );
        })
      );

      expect(result).toMatchObject({ _tag: "Failure", failure: expected });
      expect(batchSend).toHaveBeenCalledTimes(1);
    }
  });

  test.each([
    [undefined, "invalid response", "resend-invalid"],
    [408, "request timeout", "http-408"],
  ] as const)(
    "a batch error with status %s does not prove non-delivery",
    async (statusCode, message, code) => {
      batchSend = mock<BatchSendImplementation>(async () => ({
        error: { message, ...(statusCode !== undefined && { statusCode }) },
      }));
      const result = await runProvider(
        Effect.flatMap(resendProvider, (provider) =>
          settle(
            provider.sendBatch(batchMessages, {
              idempotencyKey: "campaign-batch-key",
            })
          )
        )
      );
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "EmailServiceError", code },
      });
      if (result._tag === "Failure")
        expect(result.failure).not.toHaveProperty("definitivelyUnsent");
    }
  );

  test("treats a batch response with fewer IDs than messages as unconfirmed", async () => {
    batchSend = mock<BatchSendImplementation>(async () => ({
      data: { data: [{ id: "batch-id-1" }] },
    }));

    const result = await runProvider(
      Effect.gen(function* () {
        const provider = yield* resendProvider;
        return yield* settle(
          provider.sendBatch(batchMessages, {
            idempotencyKey: "campaign-batch-key",
          })
        );
      })
    );

    expect(result).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "NetworkError",
        failureKind: "unknown-outcome",
        code: "batch-size-mismatch",
      },
    });
    expect(batchSend).toHaveBeenCalledTimes(1);
  });

  test("rejects batches with attachments without calling Resend", async () => {
    const result = await runProvider(
      Effect.gen(function* () {
        const provider = yield* resendProvider;
        return yield* provider
          .sendBatch(
            [
              {
                ...message,
                attachments: [
                  {
                    content: Buffer.from("location-map"),
                    filename: "location-map.jpeg",
                  },
                ],
              },
            ],
            { idempotencyKey: "campaign-batch-key" }
          )
          .pipe(Effect.result);
      })
    );

    expect(result).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "EmailServiceError",
        failureKind: "message",
        code: "attachments-unsupported",
      },
    });
    expect(batchSend).not.toHaveBeenCalled();
  });

  test("maps the magic-link tags and surface metadata to Resend tags", async () => {
    await runProvider(
      Effect.gen(function* () {
        const provider = yield* resendProvider;
        yield* provider.send({
          ...message,
          tags: ["account-magic-link"],
          metadata: { surface: "workspace" },
        });
      })
    );

    expect(send.mock.calls[0]?.[0]?.tags).toEqual([
      { name: "category", value: "account-magic-link" },
      { name: "surface", value: "workspace" },
    ]);
  });

  test("drops tags and metadata Resend cannot carry and forwards headers and attachments", async () => {
    const attachment = {
      content: Buffer.from("location-map"),
      contentId: "location-map",
      contentType: "image/jpeg",
      filename: "location-map.jpeg",
    };

    await runProvider(
      Effect.gen(function* () {
        const provider = yield* resendProvider;
        yield* provider.send({
          ...message,
          attachments: [attachment],
          headers: { "X-Entity-Ref-ID": "reservation-id" },
          tags: ["reservation-access", "unsafe category"],
          metadata: {
            reservationId: "reservation-id",
            ignoredNumber: 42,
            unsafeValue: "contains spaces",
            "unsafe name": "value",
          },
        });
      })
    );

    expect(send.mock.calls[0]?.[0]).toMatchObject({
      attachments: [attachment],
      headers: { "X-Entity-Ref-ID": "reservation-id" },
      tags: [
        { name: "category", value: "reservation-access" },
        { name: "reservationId", value: "reservation-id" },
      ],
    });
  });
});

/**
 * Serializes a terminal span exit for leak assertions. It reads each value as
 * stored, not through `toJSON`, and spells out error messages, stacks, and
 * causes, which are not enumerable, next to their other fields.
 */
const serializeExit = (exit: Exit.Exit<unknown, unknown>) =>
  JSON.stringify(exit, function (key, serialized) {
    const stored = this[key];
    if (stored instanceof Error) {
      return {
        ...stored,
        name: stored.name,
        message: stored.message,
        stack: stored.stack,
        cause: stored.cause,
      };
    }
    return Predicate.isObject(stored) ? { ...stored } : serialized;
  });

const captureSpans = () => {
  const ended: Array<{ exit: string; name: string }> = [];
  const tracer = Tracer.make({
    span: (options) => ({
      _tag: "Span" as const,
      name: options.name,
      spanId: "test-span-id",
      traceId: "test-trace-id",
      parent: options.parent,
      annotations: options.annotations,
      attributes: new Map<string, unknown>(),
      links: options.links,
      sampled: true,
      kind: options.kind,
      status: {
        _tag: "Started",
        startTime: 0n,
      } satisfies Tracer.SpanStatus,
      end: (_endTime: bigint, exit: Exit.Exit<unknown, unknown>) => {
        ended.push({
          exit: serializeExit(exit),
          name: options.name,
        });
      },
      attribute: () => {},
      event: () => {},
      addLinks: () => {},
    }),
  });
  return { ended, tracer };
};

const rawProviderDetail = "raw provider detail: quota exceeded for key rk_123";

const runTracedSend = (tracer: Tracer.Tracer) =>
  runProvider(
    Effect.gen(function* () {
      const provider = yield* resendProvider;
      return yield* settle(
        provider
          .send({
            ...message,
            text: "bearer text with secret-token",
          })
          .pipe(Effect.withSpan("resend.send.test"))
      );
    }).pipe(Effect.provideService(Tracer.Tracer, tracer))
  );

describe("ResendEmailProvider span censorship", () => {
  test("provider rejection leaves no raw provider message, recipient, or body in traced spans", async () => {
    send = mock<SendImplementation>(async () => ({
      error: { message: rawProviderDetail, statusCode: 429 },
    }));
    const { ended, tracer } = captureSpans();

    const result = await runTracedSend(tracer);

    expect(result._tag).toBe("Failure");
    expect(send).toHaveBeenCalledTimes(1);
    expect(ended.length).toBeGreaterThan(0);
    const traced = JSON.stringify(ended);
    // Positive control: the serializer reaches the failure's message and code.
    expect(traced).toContain("Resend cannot send now");
    expect(traced).toContain("http-429");
    expect(traced).not.toContain(rawProviderDetail);
    expect(traced).not.toContain("quota");
    expect(traced).not.toContain("rk_123");
    expect(traced).not.toContain(adaAddress);
    expect(traced).not.toContain("secret-token");
    expect(traced).not.toContain("bearer text");
    if (result._tag === "Failure") {
      expect(result.failure._tag).toBe("EmailServiceError");
    }
  });

  test("transport failure leaves no raw error message, recipient, or body in traced spans", async () => {
    const rawTransportDetail =
      "raw transport failure: getaddrinfo ENOTFOUND api.resend.com";
    send = mock<SendImplementation>(async () => {
      throw new Error(rawTransportDetail);
    });
    const { ended, tracer } = captureSpans();

    const result = await runTracedSend(tracer);

    expect(result._tag).toBe("Failure");
    expect(send).toHaveBeenCalledTimes(4);
    expect(ended.length).toBeGreaterThan(0);
    const traced = JSON.stringify(ended);
    // Positive control: the serializer reaches the failure's message and code.
    expect(traced).toContain("Resend request failed");
    expect(traced).toContain("transport");
    expect(traced).not.toContain(rawTransportDetail);
    expect(traced).not.toContain("getaddrinfo");
    expect(traced).not.toContain("ENOTFOUND");
    expect(traced).not.toContain(adaAddress);
    expect(traced).not.toContain("secret-token");
    if (result._tag === "Failure") {
      expect(result.failure._tag).toBe("NetworkError");
    }
  });
});
