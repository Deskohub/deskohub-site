import { afterEach, describe, expect, jest, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import {
  backendRevisionHeader,
  cloudRunRevisionHeader,
  previewDatabaseEndpoint,
  previewGenerationHeader,
} from "./preview-generation";
import {
  exchangePreviewProbe,
  type PreviewProbeRequest,
  type PreviewProbeTransport,
  PreviewProbeTransportService,
  preparePreviewRpcTarget,
  previewProbeBodyLimitBytes,
  previewProbeTimeoutMs,
} from "./preview-probe-exchange";
import { previewProbeTarget } from "./preview-probe-target";
import {
  type PreviewProofTarget,
  previewProofIdentity,
} from "./preview-proof-target";

const runProbe = (
  input: Parameters<typeof exchangePreviewProbe>[0],
  send: PreviewProbeTransport
) =>
  Effect.runPromise(
    exchangePreviewProbe(input).pipe(
      Effect.provideService(PreviewProbeTransportService, send),
      Effect.orElseSucceed(() => undefined)
    )
  );

const direct = "postgresql://ep-proof.example.neon.tech/neondb";
const databaseEndpoint = previewDatabaseEndpoint(direct);
if (!databaseEndpoint) throw new Error("Invalid synthetic endpoint");

const target = (
  overrides: Partial<PreviewProofTarget> = {}
): PreviewProofTarget => ({
  prNumber: 1878,
  headRef: "chore/1878-preview-probe",
  commitSha: "a".repeat(40),
  deploymentId: "dpl_Synthetic1878",
  neonBranchId: "br-synthetic-proof-1878",
  databaseEndpoint,
  ...overrides,
});

const inputFor = (expected = target()) => {
  const env = {
    VERCEL_ENV: "preview",
    VERCEL_GIT_PROVIDER: "github",
    VERCEL_GIT_REPO_ID: "1015951989",
    VERCEL_GIT_COMMIT_REF: expected.headRef,
    VERCEL_GIT_COMMIT_SHA: expected.commitSha,
    VERCEL_DEPLOYMENT_ID: expected.deploymentId,
    VERCEL_URL: "workspace-synthetic.vercel.app",
  };
  return {
    expected,
    env,
    deploymentOrigin: `https://${env.VERCEL_URL}`,
    databaseUrl: Redacted.make(direct),
  };
};

const declaredBody = (expected = target()) => {
  const identity = previewProofIdentity(expected);
  if (!identity) throw new Error("synthetic target must have an identity");
  const workerTag = identity.desired.version.revision_tag;
  return {
    commitSha: expected.commitSha,
    generation: identity.generation,
    cloudRunRevision: `${identity.desired.resources.services.api}-${workerTag}`,
    workerTag,
  };
};

const declaredHeaders = (
  body: ReturnType<typeof declaredBody>
): Record<string, string> => ({
  "content-type": "application/json",
  [backendRevisionHeader]: body.commitSha,
  [cloudRunRevisionHeader]: body.cloudRunRevision,
  [previewGenerationHeader]: body.generation,
});

const declaredResponse = (
  expected = target(),
  headers: Record<string, string> = {}
) => {
  const body = declaredBody(expected);
  return new Response(JSON.stringify(body), {
    headers: { ...declaredHeaders(body), ...headers },
  });
};

/** A body stream that records how far it was read and whether it was cancelled. */
const trackedStream = (chunks: readonly unknown[], stallAfter = Infinity) => {
  const state = { pulled: 0, cancelled: false };
  const stream = new ReadableStream({
    pull(controller) {
      if (state.pulled >= stallAfter) return new Promise(() => undefined);
      const chunk = chunks[state.pulled];
      state.pulled += 1;
      if (chunk === undefined) controller.close();
      else controller.enqueue(chunk);
      return undefined;
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { stream, state };
};

const bytes = (text: string) => new TextEncoder().encode(text);

const recording = (
  reply: (request: PreviewProbeRequest) => Promise<Response> | Response
) => {
  const requests: PreviewProbeRequest[] = [];
  const transport = async (request: PreviewProbeRequest) => {
    requests.push(request);
    return reply(request);
  };
  return { requests, transport };
};

afterEach(() => {
  jest.useRealTimers();
});

describe("exchangePreviewProbe", () => {
  test("sends one credential-free GET and returns a fresh verified proof", async () => {
    const input = inputFor();
    const probe = previewProbeTarget(input);
    if (!probe) throw new Error("synthetic input must have a probe target");
    const response = declaredResponse();
    const { requests, transport } = recording(() => response);

    const proof = await runProbe(input, transport);

    expect(proof).toEqual(declaredBody());
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request?.invoker).toBe(probe.invoker);
    expect(request?.audience).toBe(probe.audience);
    expect(request?.url).toBe(probe.url);
    const { signal, ...init } = request?.init ?? {};
    expect(init).toEqual({
      method: "GET",
      headers: { ...probe.requestHeaders, accept: "application/json" },
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
    });
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal?.aborted).toBe(true);
    expect(response.bodyUsed).toBe(true);
  });

  test("accepts JSON declared as UTF-8 and a body that fills the limit", async () => {
    for (const contentType of [
      "application/json; charset=utf-8",
      "Application/JSON;charset=UTF-8",
      'application/json; charset="utf-8"',
    ]) {
      const { transport } = recording(() =>
        declaredResponse(target(), { "content-type": contentType })
      );
      expect(await runProbe(inputFor(), transport)).toEqual(declaredBody());
    }
    const json = JSON.stringify(declaredBody());
    const padded = json.padEnd(previewProbeBodyLimitBytes, " ");
    const { transport } = recording(
      () =>
        new Response(padded, {
          headers: {
            ...declaredHeaders(declaredBody()),
            "content-length": String(previewProbeBodyLimitBytes),
          },
        })
    );
    expect(await runProbe(inputFor(), transport)).toEqual(declaredBody());
  });

  test("refuses bad inputs without calling the transport", async () => {
    const valid = inputFor();
    const inputs: unknown[] = [
      undefined,
      null,
      {},
      { ...valid, expected: undefined },
      { ...valid, expected: target({ commitSha: "not-a-sha" }) },
      { ...valid, env: { ...valid.env, VERCEL_ENV: "production" } },
      {
        ...valid,
        env: { ...valid.env, VERCEL_GIT_COMMIT_SHA: "b".repeat(40) },
      },
      { ...valid, deploymentOrigin: "https://other.vercel.app" },
      { ...valid, databaseUrl: direct },
      {
        ...valid,
        databaseUrl: Redacted.make(
          "postgresql://ep-other.example.neon.tech/db"
        ),
      },
      {
        ...valid,
        get expected(): PreviewProofTarget {
          throw new Error("hostile getter");
        },
      },
    ];
    for (const input of inputs) {
      const { requests, transport } = recording(() => declaredResponse());
      expect(
        await Reflect.apply(runProbe, undefined, [input, transport])
      ).toBeUndefined();
      expect(requests).toHaveLength(0);
    }
  });

  test("refuses a sibling preview's answer and swapped headers", async () => {
    const siblings = [
      target({ prNumber: 1879 }),
      target({ headRef: "chore/1878-other" }),
      target({ commitSha: "c".repeat(40) }),
      target({ deploymentId: "dpl_Sibling1878" }),
      target({ neonBranchId: "br-synthetic-sibling" }),
    ];
    for (const sibling of siblings) {
      const { requests, transport } = recording(() =>
        declaredResponse(sibling)
      );
      expect(await runProbe(inputFor(), transport)).toBeUndefined();
      expect(requests).toHaveLength(1);
    }
    const ours = declaredBody();
    const theirs = declaredBody(
      target({ prNumber: 1879, commitSha: "c".repeat(40) })
    );
    for (const header of [
      backendRevisionHeader,
      cloudRunRevisionHeader,
      previewGenerationHeader,
    ]) {
      const swapped = declaredHeaders(theirs)[header];
      if (swapped === undefined) throw new Error("missing synthetic header");
      const { transport } = recording(
        () =>
          new Response(JSON.stringify(ours), {
            headers: { ...declaredHeaders(ours), [header]: swapped },
          })
      );
      expect(await runProbe(inputFor(), transport)).toBeUndefined();
    }
  });

  test("verifies against the trusted fields as they were when the probe started", async () => {
    const original = target();
    const swapped = target({ prNumber: 1879, commitSha: "c".repeat(40) });
    for (const answer of [original, swapped]) {
      const input = inputFor(target());
      const { transport } = recording(() => {
        Object.assign(input.expected, swapped);
        Object.assign(input.env, {
          VERCEL_GIT_COMMIT_SHA: swapped.commitSha,
        });
        input.deploymentOrigin = "https://other.vercel.app";
        return declaredResponse(answer);
      });
      const proof = await runProbe(input, transport);
      expect(proof).toEqual(
        answer === original ? declaredBody(original) : undefined
      );
    }
  });

  test("refuses failed, foreign and non-declared responses once each", async () => {
    class SubResponse extends Response {}
    const withOwn = (property: string, value: string | number | boolean) => {
      const response = declaredResponse();
      Object.defineProperty(response, property, { value });
      return response;
    };
    const replies: Array<() => unknown> = [
      () => {
        throw new Error("synthetic transport failure");
      },
      () => Promise.reject(new Error("synthetic rejection")),
      () => undefined,
      () => ({ status: 200, headers: new Headers(), body: declaredBody() }),
      () =>
        new SubResponse(JSON.stringify(declaredBody()), {
          headers: declaredHeaders(declaredBody()),
        }),
      () => withOwn("status", 200),
      () => withOwn("redirected", true),
      () =>
        withOwn("url", "https://other.invalid/api/internal/backend-preview"),
      () => withOwn("type", "opaqueredirect"),
      () =>
        new Response(JSON.stringify(declaredBody()), {
          status: 201,
          headers: declaredHeaders(declaredBody()),
        }),
      () =>
        new Response(null, {
          status: 200,
          headers: declaredHeaders(declaredBody()),
        }),
      () => {
        const response = declaredResponse();
        void response.arrayBuffer();
        return response;
      },
      () => Response.error(),
    ];
    for (const reply of replies) {
      let calls = 0;
      const transport = async () => {
        calls += 1;
        return reply();
      };
      expect(
        await Reflect.apply(runProbe, undefined, [inputFor(), transport])
      ).toBeUndefined();
      expect(calls).toBe(1);
    }
  });

  test("rejects redirected, foreign and opaque replies independently of own properties", async () => {
    for (const [field, value] of [
      ["redirected", true],
      ["url", "https://other.invalid/api/internal/backend-preview"],
      ["type", "opaqueredirect"],
    ] as const) {
      const response = new Proxy(declaredResponse(), {
        get(source, property) {
          return property === field
            ? value
            : Reflect.get(source, property, source);
        },
      });
      const { transport, requests } = recording(() => response);
      const failure = await Effect.runPromise(
        exchangePreviewProbe(inputFor()).pipe(
          Effect.provideService(PreviewProbeTransportService, transport),
          Effect.flip
        )
      );
      expect(failure.reason).toBe("protocol");
      expect(requests).toHaveLength(1);
    }
  });

  test("refuses non-JSON content types and cancels the refused body", async () => {
    const body = declaredBody();
    for (const contentType of [
      undefined,
      "text/plain",
      "application/json; charset=latin1",
      'application/json; charset="utf-8',
      'application/json; charset=utf-8"',
      "application/problem+json",
      "application/json, text/plain",
    ]) {
      const { stream, state } = trackedStream([bytes(JSON.stringify(body))]);
      const headers: Record<string, string> = declaredHeaders(body);
      if (contentType === undefined) delete headers["content-type"];
      else headers["content-type"] = contentType;
      const { transport } = recording(() => new Response(stream, { headers }));
      expect(await runProbe(inputFor(), transport)).toBeUndefined();
      await Promise.resolve();
      expect(state.cancelled).toBe(true);
    }
  });

  test("refuses an oversized declared length without reading the body", async () => {
    for (const length of [
      String(previewProbeBodyLimitBytes + 1),
      "1e9",
      "-1",
      "",
    ]) {
      const { stream, state } = trackedStream([
        bytes(JSON.stringify(declaredBody())),
      ]);
      const { transport } = recording(
        () =>
          new Response(stream, {
            headers: {
              ...declaredHeaders(declaredBody()),
              "content-length": length,
            },
          })
      );
      expect(await runProbe(inputFor(), transport)).toBeUndefined();
      await Promise.resolve();
      expect(state.cancelled).toBe(true);
    }
  });

  test("stops an undeclared stream once it passes 8 KiB", async () => {
    const chunk = new Uint8Array(4096).fill(0x20);
    const { stream, state } = trackedStream([
      bytes(JSON.stringify(declaredBody())),
      chunk,
      chunk,
      chunk,
      chunk,
    ]);
    const { transport } = recording(
      () => new Response(stream, { headers: declaredHeaders(declaredBody()) })
    );
    expect(await runProbe(inputFor(), transport)).toBeUndefined();
    expect(state.cancelled).toBe(true);
    expect(state.pulled).toBeLessThan(5);
  });

  test("refuses bodies that are not strict UTF-8 JSON", async () => {
    const json = bytes(JSON.stringify(declaredBody()));
    const bodies: unknown[][] = [
      [new Uint8Array([0xef, 0xbb, 0xbf]), json],
      [json.slice(0, 10), new Uint8Array([0xc3]), json.slice(10)],
      [new Uint8Array([0xff]), json],
      [bytes("{not json")],
      [bytes("")],
      [bytes(""), json],
      ["not bytes"],
    ];
    for (const chunks of bodies) {
      const { stream } = trackedStream(chunks);
      const { transport } = recording(
        () => new Response(stream, { headers: declaredHeaders(declaredBody()) })
      );
      expect(await runProbe(inputFor(), transport)).toBeUndefined();
    }
  });

  test("refuses a stream that errors mid-body", async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(bytes("{"));
        controller.error(new Error("synthetic reset"));
      },
    });
    const { transport } = recording(
      () => new Response(stream, { headers: declaredHeaders(declaredBody()) })
    );
    expect(await runProbe(inputFor(), transport)).toBeUndefined();
  });

  test("distinguishes target and transport refusals without exposing provider errors", async () => {
    const { requests, transport } = recording(() =>
      Promise.reject(new Error("synthetic private detail"))
    );
    for (const [input, reason] of [
      [inputFor(target({ prNumber: 0 })), "target"],
      [inputFor(), "transport"],
    ] as const) {
      const failure = await Effect.runPromise(
        exchangePreviewProbe(input).pipe(
          Effect.provideService(PreviewProbeTransportService, transport),
          Effect.flip
        )
      );
      expect(failure.reason).toBe(reason);
      expect(JSON.stringify(failure)).not.toContain("synthetic private detail");
    }
    expect(requests).toHaveLength(1);
  });

  test("releases the request scope on a refused status or a throwing getter", async () => {
    for (const response of [
      new Response(null, { status: 201 }),
      new Proxy(declaredResponse(), {
        get(source, key) {
          if (key === "status") throw new Error("synthetic getter");
          return Reflect.get(source, key, source);
        },
      }),
    ]) {
      const { transport, requests } = recording(() => response);
      const failure = await Effect.runPromise(
        exchangePreviewProbe(inputFor()).pipe(
          Effect.provideService(PreviewProbeTransportService, transport),
          Effect.flip
        )
      );
      expect(failure.reason).toBe("protocol");
      expect(requests[0]?.init.signal?.aborted).toBe(true);
    }
  });

  test("a rejected cancel cannot replace an oversized body refusal", async () => {
    let cancelled = false;
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(previewProbeBodyLimitBytes + 1));
      },
      cancel() {
        cancelled = true;
        return Promise.reject(new Error("synthetic cancel"));
      },
    });
    const { transport } = recording(
      () => new Response(stream, { headers: declaredHeaders(declaredBody()) })
    );
    expect(await runProbe(inputFor(), transport)).toBeUndefined();
    expect(cancelled).toBe(true);
  });

  test("a stalled cancel cannot extend the body deadline", async () => {
    jest.useFakeTimers();
    let cancelled = false;
    const stream = new ReadableStream({
      cancel() {
        cancelled = true;
        return new Promise<void>(() => undefined);
      },
    });
    const { transport } = recording(
      () => new Response(stream, { headers: declaredHeaders(declaredBody()) })
    );
    const pending = Effect.runPromise(
      exchangePreviewProbe(inputFor()).pipe(
        Effect.provideService(PreviewProbeTransportService, transport),
        Effect.flip
      )
    );
    for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
    jest.advanceTimersByTime(previewProbeTimeoutMs);
    expect((await pending).reason).toBe("timeout");
    expect(cancelled).toBe(true);
  });

  test("gives up after 15 seconds on a transport that never answers", async () => {
    jest.useFakeTimers();
    let signal: AbortSignal | undefined;
    const pending = Effect.runPromise(
      exchangePreviewProbe(inputFor()).pipe(
        Effect.provideService(PreviewProbeTransportService, (request) => {
          signal = request.init.signal ?? undefined;
          return new Promise<Response>(() => undefined);
        }),
        Effect.flip
      )
    );
    await Promise.resolve();
    jest.advanceTimersByTime(previewProbeTimeoutMs - 1);
    expect(signal?.aborted).toBe(false);
    jest.advanceTimersByTime(1);
    expect(signal?.aborted).toBe(true);
    expect((await pending).reason).toBe("timeout");
  });

  test("the timeout covers a body that stalls after its first bytes", async () => {
    jest.useFakeTimers();
    const { stream, state } = trackedStream([bytes("{")], 1);
    const pending = runProbe(
      inputFor(),
      async () =>
        new Response(stream, { headers: declaredHeaders(declaredBody()) })
    );
    for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
    jest.advanceTimersByTime(previewProbeTimeoutMs);
    expect(await pending).toBeUndefined();
    expect(state.cancelled).toBe(true);
  });

  test("cancels the body of a response that arrives after the timeout", async () => {
    jest.useFakeTimers();
    const { stream, state } = trackedStream([
      bytes(JSON.stringify(declaredBody())),
    ]);
    let answer: (response: Response) => void = () => undefined;
    const pending = runProbe(
      inputFor(),
      () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        })
    );
    await Promise.resolve();
    jest.advanceTimersByTime(previewProbeTimeoutMs);
    expect(await pending).toBeUndefined();
    answer(new Response(stream, { headers: declaredHeaders(declaredBody()) }));
    for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
    expect(state.cancelled).toBe(true);
  });

  test("releases its timer once the exchange settles", async () => {
    jest.useFakeTimers();
    const { transport } = recording(() => declaredResponse());
    expect(await runProbe(inputFor(), transport)).toEqual(declaredBody());
    expect(jest.getTimerCount()).toBe(0);
  });
});

test("RPC options stay bound to the verified probe even when inputs change during transport", async () => {
  const input = inputFor();
  const original = target();
  const probe = previewProbeTarget(input);
  if (!probe) throw new Error("Missing probe");
  const proof = declaredBody(original);
  const rpc = await Effect.runPromise(
    preparePreviewRpcTarget(input).pipe(
      Effect.provideService(PreviewProbeTransportService, async () => {
        Object.assign(input.expected, {
          prNumber: 1879,
          commitSha: "b".repeat(40),
        });
        return declaredResponse(original);
      })
    )
  );
  expect(rpc).toEqual({
    invoker: probe.invoker,
    audience: probe.audience,
    url: new URL(probe.url).origin,
    path: "/rpc/preview",
    requestHeaders: probe.requestHeaders,
    expectedResponseHeaders: {
      [backendRevisionHeader]: proof.commitSha,
      [cloudRunRevisionHeader]: proof.cloudRunRevision,
      [previewGenerationHeader]: proof.generation,
    },
  });
});

test("a sibling API response cannot prepare RPC options", async () => {
  const failure = await Effect.runPromise(
    preparePreviewRpcTarget(inputFor()).pipe(
      Effect.provideService(PreviewProbeTransportService, async () =>
        declaredResponse(target({ prNumber: 1879 }))
      ),
      Effect.flip
    )
  );
  expect(failure.reason).toBe("protocol");
});
