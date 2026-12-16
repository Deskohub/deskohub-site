import { afterEach, describe, expect, jest, test } from "bun:test";
import * as Effect from "effect/Effect";
import {
  backendRevisionHeader,
  cloudRunRevisionHeader,
  previewDatabaseEndpoint,
  previewGenerationHeader,
  previewProbePath,
} from "./preview-generation";
import {
  exchangePreviewFrontendProbe,
  previewProbeBodyLimitBytes,
  previewProbeTimeoutMs,
} from "./preview-probe-exchange";
import {
  type PreviewProofTarget,
  previewProofIdentity,
} from "./preview-proof-target";

const databaseEndpoint = previewDatabaseEndpoint(
  "postgresql://ep-frontend.example.neon.tech/neondb"
);
if (!databaseEndpoint) throw new Error("Invalid synthetic endpoint");

const deploymentOrigin = "https://workspace-synthetic.vercel.app";
const probeUrl = `${deploymentOrigin}${previewProbePath}`;

const target = (
  overrides: Partial<PreviewProofTarget> = {}
): PreviewProofTarget => ({
  prNumber: 1878,
  headRef: "chore/1878-frontend-probe",
  commitSha: "a".repeat(40),
  deploymentId: "dpl_Synthetic1878",
  neonBranchId: "br-synthetic-frontend-1878",
  databaseEndpoint,
  ...overrides,
});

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
  headers: Record<string, string> = {},
  body: BodyInit = JSON.stringify(declaredBody(expected))
) =>
  new Response(body, {
    headers: { ...declaredHeaders(declaredBody(expected)), ...headers },
  });

const recording = (reply: () => Promise<Response> | Response) => {
  const requests: Array<{ url: string; init: RequestInit }> = [];
  const send = async (url: string, init: RequestInit) => {
    requests.push({ url, init });
    return reply();
  };
  return { requests, send };
};

type Input = Parameters<typeof exchangePreviewFrontendProbe>[0];
type Send = Parameters<typeof exchangePreviewFrontendProbe>[1];

const failureOf = (input: Input, send: Send) =>
  Effect.runPromise(
    exchangePreviewFrontendProbe(input, send).pipe(Effect.flip)
  );

const run = (input: Input, send: Send) =>
  Effect.runPromise(
    exchangePreviewFrontendProbe(input, send).pipe(
      Effect.orElseSucceed(() => undefined)
    )
  );

afterEach(() => {
  jest.useRealTimers();
});

describe("exchangePreviewFrontendProbe", () => {
  test("sends one hint-free GET to the deployment and returns a fresh proof", async () => {
    const response = declaredResponse();
    const { requests, send } = recording(() => response);

    const proof = await run({ expected: target(), deploymentOrigin }, send);

    expect(proof).toEqual(declaredBody());
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request?.url).toBe(probeUrl);
    const { signal, ...init } = request?.init ?? {};
    expect(init).toEqual({
      method: "GET",
      headers: { accept: "application/json" },
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
    });
    expect(signal?.aborted).toBe(true);
    expect(response.bodyUsed).toBe(true);
  });

  test("refuses malformed inputs without sending", async () => {
    const inputs: unknown[] = [
      undefined,
      null,
      {},
      { deploymentOrigin },
      { expected: target() },
      { expected: target({ commitSha: "not-a-sha" }), deploymentOrigin },
      { expected: target({ headRef: "main" }), deploymentOrigin },
      { expected: target(), deploymentOrigin: 42 },
      { expected: target(), deploymentOrigin: "http://synthetic.vercel.app" },
      {
        expected: target(),
        deploymentOrigin: "https://workspace-git-x-synthetic.vercel.app",
      },
      { expected: target(), deploymentOrigin: `${deploymentOrigin}/` },
      { expected: target(), deploymentOrigin: "https://synthetic.example" },
      {
        deploymentOrigin,
        get expected(): PreviewProofTarget {
          throw new Error("hostile getter");
        },
      },
    ];
    for (const input of inputs) {
      const { requests, send } = recording(() => declaredResponse());
      const failure: Awaited<ReturnType<typeof failureOf>> =
        await Reflect.apply(failureOf, undefined, [input, send]);
      expect(failure.reason).toBe("target");
      expect(requests).toHaveLength(0);
    }
  });

  test("refuses another PR at the same head and deployment drift", async () => {
    for (const other of [
      target({ prNumber: 1879 }),
      target({ headRef: "chore/1878-other" }),
      target({ deploymentId: "dpl_Drifted1878" }),
      target({ neonBranchId: "br-synthetic-drifted" }),
      target({ commitSha: "c".repeat(40) }),
    ]) {
      const { requests, send } = recording(() => declaredResponse(other));
      expect(
        (await failureOf({ expected: target(), deploymentOrigin }, send)).reason
      ).toBe("protocol");
      expect(requests).toHaveLength(1);
    }
  });

  test("verifies against the binding as it was when the probe started", async () => {
    const input = { expected: target(), deploymentOrigin };
    const { requests, send } = recording(() => {
      Object.assign(input.expected, { prNumber: 1879 });
      input.deploymentOrigin = "https://other.vercel.app";
      return declaredResponse(target({ prNumber: 1879 }));
    });
    expect(await run(input, send)).toBeUndefined();
    expect(requests[0]?.url).toBe(probeUrl);
  });

  test("refuses invalid headers and bodies", async () => {
    const body = declaredBody();
    const responses = [
      declaredResponse(target(), { "content-type": "text/plain" }),
      declaredResponse(target(), { [previewGenerationHeader]: "0".repeat(64) }),
      declaredResponse(target(), { [backendRevisionHeader]: "b".repeat(40) }),
      declaredResponse(target(), { "content-length": "9999999" }),
      declaredResponse(target(), {}, JSON.stringify({ ...body, extra: true })),
      declaredResponse(target(), {}, JSON.stringify({ ...body, workerTag: 1 })),
      declaredResponse(target(), {}, "{not json"),
      declaredResponse(
        target(),
        {},
        JSON.stringify(body).padEnd(previewProbeBodyLimitBytes + 1, " ")
      ),
      new Response(JSON.stringify(body), {
        status: 201,
        headers: declaredHeaders(body),
      }),
    ];
    for (const response of responses) {
      const { send } = recording(() => response);
      expect(
        (await failureOf({ expected: target(), deploymentOrigin }, send)).reason
      ).toBe("protocol");
    }
  });

  test("refuses redirected and foreign-URL replies", async () => {
    for (const [field, value] of [
      ["redirected", true],
      ["url", "https://other.vercel.app/api/internal/backend-preview"],
      ["url", `${deploymentOrigin}/elsewhere`],
      ["type", "opaqueredirect"],
    ] as const) {
      const response = new Proxy(declaredResponse(), {
        get(source, property) {
          return property === field
            ? value
            : Reflect.get(source, property, source);
        },
      });
      const { send } = recording(() => response);
      expect(
        (await failureOf({ expected: target(), deploymentOrigin }, send)).reason
      ).toBe("protocol");
    }
  });

  test("hides transport errors", async () => {
    const { send } = recording(() =>
      Promise.reject(new Error("synthetic private detail"))
    );
    const failure = await failureOf(
      { expected: target(), deploymentOrigin },
      send
    );
    expect(failure.reason).toBe("transport");
    expect(JSON.stringify(failure)).not.toContain("synthetic private detail");
  });

  test("aborts the request after the deadline", async () => {
    jest.useFakeTimers();
    let signal: AbortSignal | undefined;
    const pending = failureOf(
      { expected: target(), deploymentOrigin },
      (_url: string, init: RequestInit) => {
        signal = init.signal ?? undefined;
        return new Promise<Response>(() => undefined);
      }
    );
    await Promise.resolve();
    jest.advanceTimersByTime(previewProbeTimeoutMs - 1);
    expect(signal?.aborted).toBe(false);
    jest.advanceTimersByTime(1);
    expect(signal?.aborted).toBe(true);
    expect((await pending).reason).toBe("timeout");
  });
});
