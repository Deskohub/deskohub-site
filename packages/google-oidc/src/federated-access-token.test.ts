import { expect, test } from "bun:test";
import { Effect, Exit, Fiber, Redacted } from "effect";
import {
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import { TestClock } from "effect/testing";
import {
  federatedAccessToken,
  type GoogleIdTokenMintError,
} from "./federated-id-token";

const workloadIdentityProvider =
  "//iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/workspace-vercel-deployments/providers/deskohub-workspace";
const subjectToken = "synthetic-external-token";
const accessToken = "synthetic.federated-access_token~1+/=";
type StsOverrides = Readonly<Record<string, string | number | undefined>>;
const stsBody = (overrides: StsOverrides = {}) => ({
  access_token: accessToken,
  issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
  token_type: "Bearer",
  expires_in: 3599,
  ...overrides,
});
const stsSuccess = (overrides?: StsOverrides) =>
  Response.json(stsBody(overrides));

const fakeSts = (
  answer: (attempt: number) => Effect.Effect<Response> = () =>
    Effect.sync(() => stsSuccess())
) => {
  const calls: HttpClientRequest.HttpClientRequest[] = [];
  const httpClient = HttpClient.make((request) => {
    calls.push(request);
    return Effect.map(answer(calls.length), (response) =>
      HttpClientResponse.fromWeb(request, response)
    );
  });
  let subjectReads = 0;
  const getSubjectToken = () => {
    subjectReads += 1;
    return Promise.resolve(subjectToken);
  };
  return {
    calls,
    subjectReads: () => subjectReads,
    request: { workloadIdentityProvider, getSubjectToken, httpClient },
  };
};

const failure = (effect: ReturnType<typeof federatedAccessToken>) =>
  Effect.runPromise(Effect.flip(effect));

const expectRedacted = (
  error: GoogleIdTokenMintError,
  ...secrets: string[]
) => {
  for (const secret of secrets) {
    expect(String(error)).not.toContain(secret);
    expect(JSON.stringify(error)).not.toContain(secret);
  }
};

test("exchanges the subject once at STS and returns a redacted access token", async () => {
  const sts = fakeSts();
  const token = await Effect.runPromise(
    federatedAccessToken(sts.request).pipe(Effect.withSpan("synthetic-read"))
  );

  expect(Redacted.value(token)).toBe(accessToken);
  expect(String(token)).not.toContain(accessToken);
  expect(JSON.stringify(token)).not.toContain(accessToken);
  expect(sts.subjectReads()).toBe(1);
  expect(sts.calls).toHaveLength(1);
  const [call] = sts.calls;
  if (!call) {
    throw new Error("Expected one STS request");
  }
  const request = await Effect.runPromise(HttpClientRequest.toWeb(call));
  expect(request.url).toBe("https://sts.googleapis.com/v1/token");
  expect(request.method).toBe("POST");
  expect(request.headers.get("authorization")).toBeNull();
  expect(request.headers.get("traceparent")).toBeNull();
  expect(Object.fromEntries(new URLSearchParams(await request.text()))).toEqual(
    {
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      audience: workloadIdentityProvider,
      scope: "https://www.googleapis.com/auth/cloud-platform",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
      subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
      subject_token: subjectToken,
    }
  );
});

test("accepts repository-shaped provider names", async () => {
  for (const provider of [
    workloadIdentityProvider,
    "//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/test/providers/test",
    "//iam.googleapis.com/projects/759037106024/locations/global/workloadIdentityPools/workspace-sandbox-github/providers/deskohub-workspace",
  ]) {
    const sts = fakeSts();
    await Effect.runPromise(
      federatedAccessToken({
        ...sts.request,
        workloadIdentityProvider: provider,
      })
    );
    expect(sts.calls).toHaveLength(1);
  }
});

test("reads and exchanges again on every call and after a failure", async () => {
  const sts = fakeSts((attempt) =>
    Effect.sync(() =>
      attempt === 2
        ? new Response(null, { status: 503 })
        : stsSuccess({ access_token: `synthetic-access-token-${attempt}` })
    )
  );
  const first = await Effect.runPromise(federatedAccessToken(sts.request));
  expect(await failure(federatedAccessToken(sts.request))).toMatchObject({
    _tag: "GoogleIdTokenMintError",
    phase: "sts",
    reason: "http-status",
    status: 503,
  });
  const third = await Effect.runPromise(federatedAccessToken(sts.request));

  expect(Redacted.value(first)).toBe("synthetic-access-token-1");
  expect(Redacted.value(third)).toBe("synthetic-access-token-3");
  expect(sts.subjectReads()).toBe(3);
  expect(sts.calls).toHaveLength(3);
});

const oversized = () =>
  Response.json(stsBody({ padding: "x".repeat(16 * 1024) }));
const declaredOversized = () =>
  new Response(JSON.stringify(stsBody()), {
    headers: { "content-length": String(16 * 1024 + 1) },
  });

test.each([
  [
    "status 201",
    () => new Response(JSON.stringify(stsBody()), { status: 201 }),
  ],
  [
    "status 400 with an OAuth error",
    () =>
      Response.json(
        { error: "invalid_grant", error_description: subjectToken },
        {
          status: 400,
        }
      ),
  ],
  ["status 503", () => new Response(null, { status: 503 })],
] as const)("refuses %s without retry", async (_, answer) => {
  const sts = fakeSts(() => Effect.sync(answer));
  const error = await failure(federatedAccessToken(sts.request));
  expect(error).toMatchObject({
    _tag: "GoogleIdTokenMintError",
    phase: "sts",
    reason: "http-status",
  });
  expectRedacted(error, subjectToken, accessToken);
  expect(sts.calls).toHaveLength(1);
});

test.each([
  ["invalid JSON", () => new Response("{broken")],
  ["a JSON array", () => Response.json([stsBody()])],
  ["an empty access token", () => stsSuccess({ access_token: "" })],
  ["a malformed access token", () => stsSuccess({ access_token: "a b" })],
  ["a non-string access token", () => stsSuccess({ access_token: 42 })],
  [
    "an oversized access token",
    () => stsSuccess({ access_token: "a".repeat(4097) }),
  ],
  ["a missing access token", () => stsSuccess({ access_token: undefined })],
  ["a lowercase token type", () => stsSuccess({ token_type: "bearer" })],
  ["another token type", () => stsSuccess({ token_type: "N_A" })],
  ["a missing token type", () => stsSuccess({ token_type: undefined })],
  [
    "another issued token type",
    () =>
      stsSuccess({
        issued_token_type: "urn:ietf:params:oauth:token-type:id_token",
      }),
  ],
  [
    "a missing issued token type",
    () => stsSuccess({ issued_token_type: undefined }),
  ],
  ["a zero lifetime", () => stsSuccess({ expires_in: 0 })],
  ["a negative lifetime", () => stsSuccess({ expires_in: -1 })],
  ["a fractional lifetime", () => stsSuccess({ expires_in: 1.5 })],
  ["a string lifetime", () => stsSuccess({ expires_in: "3599" })],
  [
    "an unsafe lifetime",
    () =>
      new Response(
        JSON.stringify(stsBody()).replace("3599", "9007199254740992")
      ),
  ],
  ["a missing lifetime", () => stsSuccess({ expires_in: undefined })],
  ["an OAuth error field", () => stsSuccess({ error: "invalid_grant" })],
  [
    "an OAuth error description",
    () => stsSuccess({ error_description: subjectToken }),
  ],
  [
    "an OAuth error URI",
    () => stsSuccess({ error_uri: "https://example.test/error" }),
  ],
  ["an oversized body", oversized],
  ["an oversized declared length", declaredOversized],
  [
    "a malformed declared length",
    () =>
      new Response(JSON.stringify(stsBody()), {
        headers: { "content-length": "12x" },
      }),
  ],
  [
    "invalid UTF-8",
    () => new Response(new Uint8Array([0x7b, 0xff, 0x7d]), { status: 200 }),
  ],
] as const)("refuses a response with %s without retry", async (_, answer) => {
  const sts = fakeSts(() => Effect.sync(answer));
  const error = await failure(federatedAccessToken(sts.request));
  expect(error).toEqual(
    expect.objectContaining({
      _tag: "GoogleIdTokenMintError",
      phase: "sts",
      reason: "invalid-response",
    })
  );
  expect(error.status).toBeUndefined();
  expectRedacted(error, subjectToken, accessToken);
  expect(sts.calls).toHaveLength(1);
});

test("refuses a body that fails mid-read without retry", async () => {
  const sts = fakeSts(() =>
    Effect.sync(
      () =>
        new Response(
          new ReadableStream({
            start: (body) => body.error(new Error(subjectToken)),
          })
        )
    )
  );
  const error = await failure(federatedAccessToken(sts.request));
  expect(error).toMatchObject({ phase: "sts", reason: "transport" });
  expectRedacted(error, subjectToken);
  expect(sts.calls).toHaveLength(1);
});

test("sanitizes client failures and defects without retry", async () => {
  const answers = [
    (request: HttpClientRequest.HttpClientRequest) =>
      Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({
            request,
            cause: new Error(subjectToken),
            description: subjectToken,
          }),
        })
      ),
    () => Effect.die(new Error(subjectToken)),
    () => {
      throw new Error(subjectToken);
    },
  ];
  for (const answer of answers) {
    let calls = 0;
    const httpClient = HttpClient.make((request) => {
      calls += 1;
      return answer(request);
    });
    const error = await failure(
      federatedAccessToken({ ...fakeSts().request, httpClient })
    );
    expect(error).toMatchObject({
      _tag: "GoogleIdTokenMintError",
      phase: "sts",
      reason: "transport",
    });
    expectRedacted(error, subjectToken);
    expect(calls).toBe(1);
  }
});

test("sanitizes subject failures before any request", async () => {
  const subjects: Array<() => Promise<string>> = [
    () => Promise.reject(new Error(subjectToken)),
    () => {
      throw new Error(subjectToken);
    },
    () => Promise.resolve(""),
    // JSON.parse stands in for an untyped JavaScript caller.
    () => Promise.resolve(JSON.parse("42")),
    () => Promise.resolve(JSON.parse("null")),
  ];
  for (const getSubjectToken of subjects) {
    const sts = fakeSts();
    const error = await failure(
      federatedAccessToken({ ...sts.request, getSubjectToken })
    );
    expect(error).toMatchObject({
      _tag: "GoogleIdTokenMintError",
      phase: "subject-token",
      reason: "subject-token-unavailable",
    });
    expectRedacted(error, subjectToken);
    expect(sts.calls).toHaveLength(0);
  }
});

const invalidProviders: unknown[] = [
  undefined,
  42,
  "",
  "projects/123/locations/global/workloadIdentityPools/test/providers/test",
  "https://iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/test/providers/test",
  "//iam.googleapis.com/projects/0/locations/global/workloadIdentityPools/test/providers/test",
  "//iam.googleapis.com/projects/0123/locations/global/workloadIdentityPools/test/providers/test",
  "//iam.googleapis.com/projects/-123/locations/global/workloadIdentityPools/test/providers/test",
  "//iam.googleapis.com/projects/synthetic-project/locations/global/workloadIdentityPools/test/providers/test",
  "//iam.googleapis.com/projects/9007199254740993/locations/global/workloadIdentityPools/test/providers/test",
  "//iam.googleapis.com/projects/123/locations/europe-west1/workloadIdentityPools/test/providers/test",
  "//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/gcp-test/providers/test",
  "//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/Test/providers/test",
  "//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/abc/providers/test",
  "//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/test/providers/abc",
  `//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/test/providers/${"a".repeat(33)}`,
  "//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/test/providers/test/",
  "//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/test/providers/test\n",
  "//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/test/providers/test?x=1",
  "//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/test",
  "//evil.example.test/projects/123/locations/global/workloadIdentityPools/test/providers/test",
];

const invalidInputs = (sts: ReturnType<typeof fakeSts>): unknown[] => [
  null,
  undefined,
  "request",
  Object.create(sts.request),
  { ...sts.request, workloadIdentityProvider: undefined },
  {
    getSubjectToken: sts.request.getSubjectToken,
    httpClient: sts.request.httpClient,
  },
  Object.assign(Object.create({ httpClient: sts.request.httpClient }), {
    workloadIdentityProvider,
    getSubjectToken: sts.request.getSubjectToken,
  }),
  Object.assign(
    Object.create({ getSubjectToken: sts.request.getSubjectToken }),
    { workloadIdentityProvider, httpClient: sts.request.httpClient }
  ),
  { ...sts.request, getSubjectToken: subjectToken },
  { ...sts.request, httpClient: {} },
  { ...sts.request, httpClient: { execute: () => Effect.void } },
  { ...sts.request, httpClient: undefined },
  Object.defineProperty(
    { workloadIdentityProvider, httpClient: sts.request.httpClient },
    "getSubjectToken",
    { get: () => subjectToken, enumerable: true }
  ),
  Object.defineProperty(
    { workloadIdentityProvider, getSubjectToken: sts.request.getSubjectToken },
    "httpClient",
    { set: () => undefined, enumerable: true }
  ),
  Object.defineProperty(
    {
      getSubjectToken: sts.request.getSubjectToken,
      httpClient: sts.request.httpClient,
    },
    "workloadIdentityProvider",
    {
      get: () => {
        throw new Error(subjectToken);
      },
      enumerable: true,
    }
  ),
  new Proxy(sts.request, {
    getOwnPropertyDescriptor: () => {
      throw new Error(subjectToken);
    },
  }),
  ...invalidProviders.map((provider) => ({
    ...sts.request,
    workloadIdentityProvider: provider,
  })),
];

test("refuses malformed input before reading the subject or sending", async () => {
  const sts = fakeSts();
  for (const input of invalidInputs(sts)) {
    const error = await failure(
      // An untyped JavaScript caller can pass anything.
      Reflect.apply(federatedAccessToken, undefined, [input])
    );
    expect(error).toMatchObject({
      _tag: "GoogleIdTokenMintError",
      phase: "input",
      reason: "invalid-input",
    });
    expectRedacted(error, subjectToken);
  }
  expect(sts.subjectReads()).toBe(0);
  expect(sts.calls).toHaveLength(0);
});

test("snapshots own accessor fields once", async () => {
  const sts = fakeSts();
  const reads = { provider: 0, subject: 0, client: 0 };
  const getSubjectToken = function (this: unknown) {
    expect(this).toBe(input);
    return sts.request.getSubjectToken();
  };
  const input = {
    get workloadIdentityProvider() {
      reads.provider += 1;
      return reads.provider === 1 ? workloadIdentityProvider : "invalid";
    },
    get getSubjectToken() {
      reads.subject += 1;
      return reads.subject === 1
        ? getSubjectToken
        : () => Promise.reject(new Error("Read the getter twice"));
    },
    get httpClient() {
      reads.client += 1;
      return sts.request.httpClient;
    },
  };
  const token = await Effect.runPromise(federatedAccessToken(input));
  expect(Redacted.value(token)).toBe(accessToken);
  expect(reads).toEqual({ provider: 1, subject: 1, client: 1 });
  expect(sts.subjectReads()).toBe(1);
  expect(sts.calls).toHaveLength(1);
});

test("preserves interruption while reading the subject or exchanging", async () => {
  const subjectStarted = Promise.withResolvers<void>();
  const pendingSubject = fakeSts();
  const whileReading = await Effect.gen(function* () {
    const fiber = yield* federatedAccessToken({
      ...pendingSubject.request,
      getSubjectToken: () => {
        subjectStarted.resolve();
        return new Promise<string>(() => undefined);
      },
    }).pipe(Effect.forkChild({ startImmediately: true }));
    yield* Effect.promise(() => subjectStarted.promise);
    yield* Fiber.interrupt(fiber);
    return yield* Fiber.await(fiber);
  }).pipe(Effect.runPromise);
  expect(Exit.hasInterrupts(whileReading)).toBe(true);
  expect(pendingSubject.calls).toHaveLength(0);

  const signals: AbortSignal[] = [];
  const httpClient = HttpClient.make((_request, _url, signal) => {
    signals.push(signal);
    return Effect.never;
  });
  const whileExchanging = await Effect.gen(function* () {
    const fiber = yield* federatedAccessToken({
      ...fakeSts().request,
      httpClient,
    }).pipe(Effect.forkChild({ startImmediately: true }));
    while (signals.length === 0) {
      yield* Effect.yieldNow;
    }
    yield* Fiber.interrupt(fiber);
    return yield* Fiber.await(fiber);
  }).pipe(Effect.runPromise);
  expect(Exit.hasInterrupts(whileExchanging)).toBe(true);
  expect(Exit.isFailure(whileExchanging)).toBe(true);
  expect(signals).toHaveLength(1);
  expect(signals[0]?.aborted).toBe(true);
});

test("times out a stalled exchange once without retry", async () => {
  const signals: AbortSignal[] = [];
  const httpClient = HttpClient.make((_request, _url, signal) => {
    signals.push(signal);
    return Effect.never;
  });
  const error = await Effect.gen(function* () {
    const pending = yield* Effect.flip(
      federatedAccessToken({ ...fakeSts().request, httpClient })
    ).pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("16 seconds");
    return yield* Fiber.join(pending);
  }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);
  expect(error).toMatchObject({
    _tag: "GoogleIdTokenMintError",
    phase: "sts",
    reason: "timeout",
  });
  expect(signals).toHaveLength(1);
  expect(signals[0]?.aborted).toBe(true);
});
