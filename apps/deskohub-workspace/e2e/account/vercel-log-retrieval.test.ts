import { describe, expect, test } from "bun:test";
import assert from "node:assert/strict";
import { supportedLocales } from "@deskohub/i18n/locale-registry";
import { testEmailAddress } from "@deskohub/test-email";
import { renderMagicLinkEmail } from "@deskohub/workspace-backend/features/account/auth/magic-link-email";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { createCensoredOtelSpanExporter } from "../../shared/backend/logging/censorship";
import { createTracingLive } from "../../shared/backend/observability/telemetry-sinks";
import { withInstantSleeps } from "../../shared/testing/workspace-test-clock.test-utils";
import { makeWorkspaceE2EEnvironment } from "../e2e-env";
import {
  makeTestE2EEnvironment,
  validE2ERuntimeEnvironment,
} from "../e2e-env.test-fixture";
import { redact } from "../redaction";
import { workspaceE2ERunIdSchema } from "../run-identifiers";
import {
  E2ERunContextService,
  E2ETelemetryService,
} from "../services/telemetry";
import {
  getAccountE2EConfig,
  makeWorkspaceE2EAccountRecipient,
} from "./config";
import {
  resolveWorkspaceE2EPreviewLogs,
  type WorkspaceE2EMagicLinkRequest,
} from "./vercel-log-retrieval";

const config = getAccountE2EConfig(
  makeWorkspaceE2EEnvironment({
    ...validE2ERuntimeEnvironment,
    WORKSPACE_E2E_VERCEL_PROJECT: "workspace-preview-project",
    WORKSPACE_E2E_VERCEL_TOKEN: "vercel-log-read-token",
  }),
  workspaceE2ERunIdSchema.make("1234567890-2")
);

const recipient = makeWorkspaceE2EAccountRecipient(config, "retrieval");
const expectedHost = config.expectedHost;
const authOrigin = `https://${expectedHost}`;
const callbackPath = `/${config.locale}/auth/callback`;
const deployment = {
  id: "dpl-synthetic",
  ownerId: "team-synthetic",
  projectId: "workspace-preview-project",
};

const magicLinkWithCallback = (token: string, callback: string) =>
  `${authOrigin}/api/auth/magic-link/verify?token=${token}&callbackURL=${encodeURIComponent(callback)}`;

const magicLink = (token: string) => magicLinkWithCallback(token, callbackPath);

const previewE2ELine = (text: string, recipientOverride?: string | null) =>
  JSON.stringify({
    code: "account.magic-link.preview-e2e",
    ...(recipientOverride === null
      ? {}
      : { recipient: recipientOverride ?? recipient }),
    message: "Synthetic preview magic-link text body for E2E retrieval.",
    text,
  });

type LogRow = Record<string, unknown>;
type FetchHandler = (
  request: Request,
  historyCall: number
) => Response | Promise<Response>;

const log = (message: unknown, messageTruncated?: unknown): LogRow => ({
  message,
  ...(messageTruncated === undefined ? {} : { messageTruncated }),
});

const row = (
  requestId: string,
  logs: readonly LogRow[],
  overrides: LogRow = {}
): LogRow => ({
  deploymentId: deployment.id,
  logs,
  requestId,
  timestamp: "2026-10-01T12:00:00.001Z",
  ...overrides,
});

const page = (rows: readonly LogRow[], hasMoreRows = false) => ({
  hasMoreRows,
  rows,
});

const makeHttpHarness = (
  handleHistory: FetchHandler,
  deploymentPayload: unknown = deployment
) => {
  const requests: Request[] = [];
  let historyCall = 0;
  const fetch = async (input: URL | RequestInfo, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    requests.push(request.clone());
    const url = new URL(request.url);
    if (
      url.origin === "https://api.vercel.com" &&
      url.pathname === `/v13/deployments/${expectedHost}`
    ) {
      const payload = await (typeof deploymentPayload === "function"
        ? deploymentPayload()
        : deploymentPayload);
      return payload instanceof Response
        ? payload.clone()
        : Response.json(payload);
    }
    if (
      url.origin === "https://vercel.com" &&
      url.pathname === "/api/logs/request-logs"
    ) {
      return handleHistory(request, historyCall++);
    }
    return new Response("synthetic private route response", { status: 404 });
  };
  const layer = FetchHttpClient.layer.pipe(
    Layer.provide(
      Layer.succeed(
        FetchHttpClient.Fetch,
        Object.assign(fetch, {
          preconnect: () => {
            throw new Error("unexpected Vercel preconnect");
          },
        })
      )
    )
  );
  return { layer, requests };
};

const makeRetrieval = (
  handleHistory: FetchHandler,
  requestOverrides: Partial<Partial<WorkspaceE2EMagicLinkRequest>> = {},
  deploymentPayload: unknown = deployment
) => {
  const harness = makeHttpHarness(handleHistory, deploymentPayload);
  const request = {
    callbackPath,
    deadlineAfterMs: 500,
    pollIntervalMs: 5,
    recipient,
    startedAt: new Date("2026-10-01T12:00:00.000Z"),
    ...requestOverrides,
  };
  const result = Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const previewLogs = yield* resolveWorkspaceE2EPreviewLogs(config);
        return yield* previewLogs.retrieveMagicLink(request);
      })
    ).pipe(Effect.provide(harness.layer))
  );
  return { ...harness, result };
};

const makeSignInEmailRetrieval = (
  handleHistory: FetchHandler,
  requestOverrides: Partial<Partial<WorkspaceE2EMagicLinkRequest>> = {},
  deploymentPayload: unknown = deployment
) => {
  const harness = makeHttpHarness(handleHistory, deploymentPayload);
  const request = {
    callbackPath,
    deadlineAfterMs: 500,
    pollIntervalMs: 5,
    recipient,
    startedAt: new Date("2026-10-01T12:00:00.000Z"),
    ...requestOverrides,
  };
  const result = Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const previewLogs = yield* resolveWorkspaceE2EPreviewLogs(config);
        return yield* previewLogs.retrieveSignInEmail(request);
      })
    ).pipe(Effect.provide(harness.layer))
  );
  return { ...harness, result };
};

const captureFailure = (result: Promise<string>) =>
  result.then(
    () => {
      throw new Error("expected Vercel log retrieval to fail");
    },
    (failure: unknown) => failure
  );

const traceFailedRetrieval = async (
  handleHistory: FetchHandler,
  requestOverrides: Partial<Partial<WorkspaceE2EMagicLinkRequest>> = {}
) => {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    spanProcessors: [
      new SimpleSpanProcessor(createCensoredOtelSpanExporter(exporter)),
    ],
  });
  const harness = makeHttpHarness(handleHistory);
  const tracingLayer = createTracingLive({
    provider,
    serviceName: "deskohub-workspace-e2e-test",
  });
  const telemetryLayer = E2ETelemetryService.Default.pipe(
    Layer.provide(E2ERunContextService.layer(makeTestE2EEnvironment()))
  );
  const e2eTelemetryLayer = Layer.merge(
    Layer.merge(harness.layer, tracingLayer),
    telemetryLayer
  );
  const request: WorkspaceE2EMagicLinkRequest = {
    callbackPath,
    deadlineAfterMs: 50,
    pollIntervalMs: 5_000,
    recipient,
    startedAt: new Date("2026-10-01T12:00:00.000Z"),
    ...requestOverrides,
  };

  let failure: unknown;
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const telemetry = yield* E2ETelemetryService;
          return yield* telemetry.traceStep({
            caseId: "account-magic-link",
            effect: Effect.gen(function* () {
              const previewLogs = yield* resolveWorkspaceE2EPreviewLogs(config);
              return yield* previewLogs.retrieveMagicLink(request);
            }),
            stepId: "retrieves-delivered-single-use-link",
            timeoutMs: config.timeouts.authDelivery,
          });
        })
      ).pipe(Effect.provide(e2eTelemetryLayer))
    );
  } catch (error) {
    failure = error;
  }

  try {
    await provider.forceFlush();
    return {
      failure,
      requests: harness.requests,
      spans: exporter.getFinishedSpans(),
    };
  } finally {
    await provider.shutdown();
  }
};

const logPollStepAttributes = (
  spans: ReturnType<InMemorySpanExporter["getFinishedSpans"]>
) => {
  const span = spans.find(
    (candidate) =>
      candidate.name === "e2e.step" &&
      candidate.attributes["e2e.step.id"] ===
        "retrieves-delivered-single-use-link"
  );
  if (!span) throw new Error("expected the log retrieval step span");
  return Object.fromEntries(
    Object.entries(span.attributes).filter(([key]) =>
      key.startsWith("e2e.account.log_poll.")
    )
  );
};

describe("workspace e2e Vercel log retrieval", () => {
  test("uses only the selected deployment and project history resources", async () => {
    const startedAt = new Date("2026-09-28T12:00:00.000Z");
    const { requests, result } = makeRetrieval(
      () =>
        Response.json(
          page([
            row("req-synthetic", [log(previewE2ELine(magicLink("token")))]),
          ])
        ),
      { startedAt }
    );

    await expect(result).resolves.toBe(magicLink("token"));

    expect(
      requests.map((request) => {
        const url = new URL(request.url);
        return `${request.method} ${url.origin}${url.pathname}`;
      })
    ).toEqual([
      `GET https://api.vercel.com/v13/deployments/${expectedHost}`,
      "GET https://vercel.com/api/logs/request-logs",
    ]);
    expect(
      requests.every(
        (request) =>
          request.headers.get("authorization") ===
            "Bearer vercel-log-read-token" &&
          !request.url.includes("vercel-log-read-token")
      )
    ).toBe(true);
    const query = new URL(requests[1]?.url ?? "https://vercel.com")
      .searchParams;
    expect(query.get("projectId")).toBe("workspace-preview-project");
    expect(query.get("ownerId")).toBe("team-synthetic");
    expect(query.get("deploymentId")).toBe(deployment.id);
    expect(query.get("page")).toBe("0");
    expect(query.get("search")).toBe("account.magic-link.preview-e2e");
    expect(Number(query.get("startDate"))).toBe(startedAt.getTime());
    expect(Number(query.get("endDate"))).toBeGreaterThanOrEqual(
      startedAt.getTime()
    );
    expect(
      requests.some((request) =>
        /\/v2\/user|\/teams(?:\/|$)/.test(new URL(request.url).pathname)
      )
    ).toBe(false);
  });

  test("excludes older rows by their provider timestamp", async () => {
    const oldEntry = row("req-old", [log(previewE2ELine(magicLink("old")))], {
      timestamp: "2026-10-01T11:59:59.999Z",
    });
    const freshEntry = row("req-fresh", [
      log(previewE2ELine(magicLink("fresh"))),
    ]);
    const { result } = makeRetrieval(() =>
      Response.json(page([oldEntry, freshEntry]))
    );

    await expect(result).resolves.toBe(magicLink("fresh"));
  });

  test("does not export preview URLs or Vercel identifiers in HTTP spans", async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [
        new SimpleSpanProcessor(createCensoredOtelSpanExporter(exporter)),
      ],
    });
    const body = previewE2ELine(magicLink("private-link-token"));
    const harness = makeHttpHarness(() =>
      Response.json(page([row("req-match", [log(body)])]))
    );
    const tracingLayer = createTracingLive({
      provider,
      serviceName: "deskohub-workspace-e2e-test",
    });
    const telemetryLayer = E2ETelemetryService.Default.pipe(
      Layer.provide(E2ERunContextService.layer(makeTestE2EEnvironment()))
    );
    const e2eTelemetryLayer = Layer.merge(
      Layer.merge(harness.layer, tracingLayer),
      telemetryLayer
    );
    try {
      await expect(
        Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const telemetry = yield* E2ETelemetryService;
              return yield* telemetry.traceStep({
                caseId: "account-magic-link",
                effect: Effect.gen(function* () {
                  const previewLogs =
                    yield* resolveWorkspaceE2EPreviewLogs(config);
                  return yield* previewLogs.retrieveMagicLink({
                    callbackPath,
                    recipient,
                    startedAt: new Date("2026-10-01T12:00:00.000Z"),
                  });
                }),
                stepId: "retrieves-delivered-single-use-link",
                timeoutMs: config.timeouts.authDelivery,
              });
            })
          ).pipe(Effect.provide(e2eTelemetryLayer))
        )
      ).resolves.toBe(magicLink("private-link-token"));
      await provider.forceFlush();

      const spans = exporter.getFinishedSpans();
      expect(spans.length).toBeGreaterThan(0);
      expect(
        spans.some(
          (span) =>
            span.name === "e2e.step" &&
            span.attributes["e2e.step.id"] ===
              "retrieves-delivered-single-use-link"
        )
      ).toBe(true);
      expect(logPollStepAttributes(spans)).toEqual({
        "e2e.account.log_poll.completed_query_count_cumulative": 1,
        "e2e.account.log_poll.last_returned_entry_count": 1,
        "e2e.account.log_poll.last_marker_count": 1,
        "e2e.account.log_poll.baseline_excluded_marker_count_cumulative": 0,
        "e2e.account.log_poll.before_started_at_marker_count_cumulative": 0,
        "e2e.account.log_poll.other_recipient_candidate_count_cumulative": 0,
        "e2e.account.log_poll.matching_entry_count_cumulative": 1,
        "e2e.account.log_poll.last_marker_min_timestamp_delta_ms": 1,
        "e2e.account.log_poll.last_marker_max_timestamp_delta_ms": 1,
      });
      const exported = JSON.stringify(spans);
      expect(exported).not.toContain(expectedHost);
      expect(exported).not.toContain(deployment.id);
      expect(exported).not.toContain(deployment.ownerId);
      expect(exported).not.toContain(deployment.projectId);
      expect(exported).not.toContain(body);
      expect(exported).not.toContain("private-link-token");
    } finally {
      await provider.shutdown();
    }
  });

  test("fails before log retrieval when the immutable host resolves to another project", async () => {
    const { requests, result } = makeRetrieval(
      () => Response.json(page([])),
      {},
      { ...deployment, projectId: "another-project" }
    );

    await expect(result).rejects.toMatchObject({
      _tag: "WorkspaceE2EError",
      diagnosticCode: "auth_delivery_message_retrieve_failed",
      message: "Vercel preview deployment did not match the configured project",
      operation: "resolve Vercel preview deployment",
    });
    expect(requests).toHaveLength(1);
  });

  test("uses numeric HTTP status and discards the private response body", async () => {
    const privateBody =
      "sentinel-private-link https://private.example.test/?token=private-value";
    const { requests, result } = makeRetrieval(
      () => new Response(privateBody, { status: 403 })
    );

    const failure = await captureFailure(result);
    expect(failure).toMatchObject({
      _tag: "WorkspaceE2EError",
      diagnosticCode: "auth_delivery_message_retrieve_failed",
      message: "query Vercel preview runtime logs failed (HTTP 403)",
      operation: "query Vercel preview runtime logs",
    });
    expect(requests).toHaveLength(2);
    assert(failure instanceof Error);
    expect(failure.cause).toBeUndefined();
    const failureText = [
      String(failure),
      failure.message,
      JSON.stringify(failure),
    ].join(" ");
    expect(failureText).not.toContain(privateBody);
    expect(failureText).not.toContain("private-value");
  });

  test("retries a transient history gateway failure within the retrieval deadline", async () => {
    const { requests, result } = makeRetrieval((_request, call) =>
      call === 0
        ? new Response("gateway timeout", { status: 504 })
        : Response.json(
            page([
              row("req-after-gateway-timeout", [
                log(previewE2ELine(magicLink("after-gateway-timeout"))),
              ]),
            ])
          )
    );

    expect(await result).toBe(magicLink("after-gateway-timeout"));
    expect(
      requests.filter(
        (request) => new URL(request.url).pathname === "/api/logs/request-logs"
      )
    ).toHaveLength(2);
  });

  test("reports the last transient provider failure when the deadline expires", async () => {
    const { requests, result } = makeRetrieval(
      () => new Response("bad gateway", { status: 502 }),
      { deadlineAfterMs: 60 }
    );

    const failure = await captureFailure(result);
    expect(failure).toMatchObject({
      _tag: "WorkspaceE2EError",
      diagnosticCode: "auth_delivery_message_retrieve_failed",
      message: "query Vercel preview runtime logs failed (HTTP 502)",
      operation: "query Vercel preview runtime logs",
    });
    expect(
      requests.filter(
        (request) => new URL(request.url).pathname === "/api/logs/request-logs"
      ).length
    ).toBeGreaterThan(1);
  });

  test("retries transient deployment metadata failures within the retrieval deadline", async () => {
    let metadataCalls = 0;
    const harness = makeHttpHarness(
      () =>
        Response.json(
          page([
            row("req-after-metadata-retry", [
              log(previewE2ELine(magicLink("after-metadata-retry"))),
            ]),
          ])
        ),
      () => {
        metadataCalls += 1;
        return metadataCalls === 1
          ? new Response("unavailable", { status: 503 })
          : Response.json(deployment);
      }
    );
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const previewLogs = yield* resolveWorkspaceE2EPreviewLogs(config);
          return yield* previewLogs.retrieveMagicLink({
            callbackPath,
            deadlineAfterMs: 500,
            pollIntervalMs: 5,
            recipient,
            startedAt: new Date("2026-10-01T12:00:00.000Z"),
          });
        })
      ).pipe(Effect.provide(harness.layer))
    );

    expect(result).toBe(magicLink("after-metadata-retry"));
    expect(metadataCalls).toBe(2);
  });

  test("reports an unobserved entry when the deadline clips a request after history answered", async () => {
    const { result } = makeRetrieval(
      (_request, call) =>
        call === 0
          ? Response.json(page([]))
          : new Response(new ReadableStream({ start() {} })),
      { deadlineAfterMs: 60 }
    );

    const failure = await captureFailure(result);
    expect(failure).toMatchObject({
      _tag: "WorkspaceE2EError",
      diagnosticCode: "auth_delivery_message_not_observed",
      operation: "poll Vercel preview runtime logs",
    });
  });

  test("retries a transient gateway failure while listing baseline entries", async () => {
    const harness = makeHttpHarness((_request, call) =>
      call === 0
        ? new Response("gateway timeout", { status: 504 })
        : Response.json(
            page([
              row("req-baseline", [log(previewE2ELine(magicLink("baseline")))]),
            ])
          )
    );

    const baseline = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const previewLogs = yield* resolveWorkspaceE2EPreviewLogs(config);
          return yield* previewLogs.listSyntheticLogEntryIds({
            recipient,
            startedAt: new Date("2026-10-01T12:00:00.000Z"),
          });
        })
      ).pipe(withInstantSleeps, Effect.provide(harness.layer))
    );

    expect(baseline).toEqual(["req-baseline:0"]);
  });

  test("keeps non-transient baseline failures terminal", async () => {
    const harness = makeHttpHarness(
      () => new Response("forbidden", { status: 403 })
    );

    const failure = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const previewLogs = yield* resolveWorkspaceE2EPreviewLogs(config);
          return yield* previewLogs
            .listSyntheticLogEntryIds({
              recipient,
              startedAt: new Date("2026-10-01T12:00:00.000Z"),
            })
            .pipe(Effect.flip);
        })
      ).pipe(Effect.provide(harness.layer))
    );

    expect(failure).toMatchObject({
      diagnosticCode: "auth_delivery_message_retrieve_failed",
      message: "query Vercel preview runtime logs failed (HTTP 403)",
    });
    expect(
      harness.requests.filter(
        (request) => new URL(request.url).pathname === "/api/logs/request-logs"
      )
    ).toHaveLength(1);
  });

  test("discards transport failure details", async () => {
    const privateDetail = "sentinel-private-transport-value";
    const { result } = makeRetrieval(() => {
      throw new Error(`private transport failure ${privateDetail}`);
    });

    const failure = await captureFailure(result);
    expect(failure).toMatchObject({
      _tag: "WorkspaceE2EError",
      diagnosticCode: "auth_delivery_message_retrieve_failed",
      message: "query Vercel preview runtime logs failed (request-failed)",
      operation: "query Vercel preview runtime logs",
    });
    assert(failure instanceof Error);
    expect(failure.cause).toBeUndefined();
    expect(JSON.stringify(failure)).not.toContain(privateDetail);
  });

  test("bounds deployment metadata by the remaining retrieval deadline", async () => {
    const delayedMetadata = new Promise<Response>((resolve) =>
      setTimeout(() => resolve(Response.json(deployment)), 80)
    );
    const { requests, result } = makeRetrieval(
      () => Response.json(page([])),
      { deadlineAfterMs: 20 },
      delayedMetadata
    );

    await expect(result).rejects.toMatchObject({
      _tag: "WorkspaceE2EError",
      diagnosticCode: "auth_delivery_message_retrieve_failed",
      message: "resolve Vercel preview deployment failed (timeout)",
      operation: "resolve Vercel preview deployment",
    });
    expect(requests).toHaveLength(1);
  });

  test("clips an empty-history poll sleep and traces terminal poll counts", async () => {
    const startedAt = Date.now();
    const { failure, requests, spans } = await traceFailedRetrieval(() =>
      Response.json(page([]))
    );

    expect(failure).toMatchObject({
      _tag: "WorkspaceE2EError",
      diagnosticCode: "auth_delivery_message_not_observed",
      message:
        "Vercel log retrieval did not observe the preview magic-link entry before the deadline",
      operation: "poll Vercel preview runtime logs",
    });
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(
      requests.filter(
        (request) => new URL(request.url).pathname === "/api/logs/request-logs"
      )
    ).toHaveLength(1);
    const attributes = logPollStepAttributes(spans);
    expect(attributes).toEqual({
      "e2e.account.log_poll.completed_query_count_cumulative": 1,
      "e2e.account.log_poll.last_returned_entry_count": 0,
      "e2e.account.log_poll.last_marker_count": 0,
      "e2e.account.log_poll.baseline_excluded_marker_count_cumulative": 0,
      "e2e.account.log_poll.before_started_at_marker_count_cumulative": 0,
      "e2e.account.log_poll.other_recipient_candidate_count_cumulative": 0,
      "e2e.account.log_poll.matching_entry_count_cumulative": 0,
    });
  });

  test("traces marker filters without exporting synthetic log content", async () => {
    const syntheticRecipient = testEmailAddress("other-recipient-private");
    const hiddenRowId = "request-row-private-baseline";
    const startedAt = new Date("2026-10-01T12:00:00.000Z");
    const excludedMarker = row(
      hiddenRowId,
      [log(previewE2ELine("excluded marker content"))],
      { timestamp: "2026-10-01T12:00:00.001Z" }
    );
    const beforeStartMarker = row(
      "request-row-private-before-start",
      [log(previewE2ELine("before start marker content"))],
      { timestamp: "2026-10-01T11:59:59.999Z" }
    );
    const otherRecipientMarker = row(
      "request-row-private-other-recipient",
      [
        log(
          previewE2ELine("other recipient marker content", syntheticRecipient)
        ),
      ],
      { timestamp: "2026-10-01T12:00:00.003Z" }
    );
    const { failure, requests, spans } = await traceFailedRetrieval(
      () =>
        Response.json(
          page([excludedMarker, beforeStartMarker, otherRecipientMarker])
        ),
      {
        excludeLogEntryIds: [`${hiddenRowId}:0`],
        startedAt,
      }
    );

    expect(failure).toMatchObject({
      _tag: "WorkspaceE2EError",
      diagnosticCode: "auth_delivery_message_not_observed",
      operation: "poll Vercel preview runtime logs",
    });
    expect(
      requests.filter(
        (request) => new URL(request.url).pathname === "/api/logs/request-logs"
      )
    ).toHaveLength(1);
    expect(logPollStepAttributes(spans)).toEqual({
      "e2e.account.log_poll.completed_query_count_cumulative": 1,
      "e2e.account.log_poll.last_returned_entry_count": 3,
      "e2e.account.log_poll.last_marker_count": 3,
      "e2e.account.log_poll.baseline_excluded_marker_count_cumulative": 1,
      "e2e.account.log_poll.before_started_at_marker_count_cumulative": 1,
      "e2e.account.log_poll.other_recipient_candidate_count_cumulative": 1,
      "e2e.account.log_poll.matching_entry_count_cumulative": 0,
      "e2e.account.log_poll.last_marker_min_timestamp_delta_ms": -1,
      "e2e.account.log_poll.last_marker_max_timestamp_delta_ms": 3,
    });
    const exported = JSON.stringify(spans);
    expect(exported).not.toContain(syntheticRecipient);
    expect(exported).not.toContain(hiddenRowId);
    expect(exported).not.toContain("request-row-private-before-start");
    expect(exported).not.toContain("request-row-private-other-recipient");
    expect(exported).not.toContain("excluded marker content");
    expect(exported).not.toContain("before start marker content");
    expect(exported).not.toContain("other recipient marker content");
  });

  test("reads later pages when the history response reports more rows", async () => {
    const { requests, result } = makeRetrieval((request) => {
      const pageNumber = Number(new URL(request.url).searchParams.get("page"));
      return Response.json(
        page(
          pageNumber === 0
            ? [row("req-older", [log("unrelated runtime log")])]
            : [row("req-match", [log(previewE2ELine(magicLink("token")))])],
          pageNumber === 0
        )
      );
    });

    await expect(result).resolves.toBe(magicLink("token"));
    expect(
      requests
        .filter(
          (request) =>
            new URL(request.url).pathname === "/api/logs/request-logs"
        )
        .map((request) => new URL(request.url).searchParams.get("page"))
    ).toEqual(["0", "1"]);
  });

  test("fails closed when history remains incomplete at the request-row cap", async () => {
    const rows = Array.from({ length: 100 }, (_, index) =>
      row(
        `req-${index}`,
        index === 0
          ? [log(previewE2ELine(magicLink("possibly-hidden-duplicate")))]
          : [log("unrelated runtime log")]
      )
    );
    const { requests, result } = makeRetrieval(() =>
      Response.json(page(rows, true))
    );

    await expect(result).rejects.toMatchObject({
      _tag: "WorkspaceE2EError",
      diagnosticCode: "auth_delivery_message_invalid",
      message: "Vercel runtime log payload was invalid",
    });
    expect(
      requests.filter(
        (request) => new URL(request.url).pathname === "/api/logs/request-logs"
      )
    ).toHaveLength(1);
  });

  test("fails closed when a later history page is empty but still has more rows", async () => {
    const { requests, result } = makeRetrieval((request) => {
      const pageNumber = Number(new URL(request.url).searchParams.get("page"));
      return Response.json(
        page(
          pageNumber === 0
            ? [
                row("req-partial-match", [
                  log(previewE2ELine(magicLink("partial"))),
                ]),
              ]
            : [],
          true
        )
      );
    });

    await expect(result).rejects.toMatchObject({
      _tag: "WorkspaceE2EError",
      diagnosticCode: "auth_delivery_message_invalid",
      message: "Vercel runtime log payload was invalid",
    });
    expect(
      requests.filter(
        (request) => new URL(request.url).pathname === "/api/logs/request-logs"
      )
    ).toHaveLength(2);
  });

  test("bounds all history pages by the remaining retrieval deadline", async () => {
    const { requests, result } = makeRetrieval(
      async (request) => {
        const pageNumber = Number(
          new URL(request.url).searchParams.get("page")
        );
        await new Promise((resolve) => globalThis.setTimeout(resolve, 80));
        return Response.json(
          page(
            pageNumber === 0
              ? [row("req-older", [log("unrelated runtime log")])]
              : [row("req-match", [log(previewE2ELine(magicLink("token")))])],
            pageNumber === 0
          )
        );
      },
      { deadlineAfterMs: 120 }
    );

    await expect(result).rejects.toMatchObject({
      _tag: "WorkspaceE2EError",
      diagnosticCode: "auth_delivery_message_retrieve_failed",
      message: "query Vercel preview runtime logs failed (timeout)",
      operation: "query Vercel preview runtime logs",
    });
    expect(
      requests
        .filter(
          (request) =>
            new URL(request.url).pathname === "/api/logs/request-logs"
        )
        .map((request) => new URL(request.url).searchParams.get("page"))
    ).toEqual(["0", "1"]);
  });

  test("matches the individual nested log, not the request-level message", async () => {
    const { result } = makeRetrieval(() =>
      Response.json(
        page([
          row("req-decoy", [log("unrelated runtime log")], {
            message: previewE2ELine(magicLink("decoy")),
          }),
        ])
      )
    );

    await expect(result).rejects.toThrow("before the deadline");
  });

  test("accepts auth-return attempt queries in relative and same-origin callbacks", async () => {
    const callbackWithAttempt = `${callbackPath}?attempt=attempt-synthetic`;
    const absoluteCallbackWithAttempt = `https://${expectedHost}${callbackWithAttempt}`;

    for (const callback of [callbackWithAttempt, absoluteCallbackWithAttempt]) {
      const link = magicLinkWithCallback("attempt-token", callback);
      const { result } = makeRetrieval(() =>
        Response.json(page([row("req-attempt", [log(previewE2ELine(link))])]))
      );
      await expect(result).resolves.toBe(link);
    }
  });

  test("deduplicates repeated copies of the same auth link", async () => {
    const link = magicLink("deduplicated-token");
    const text = previewE2ELine(`${link}\n${link}`);
    const { result } = makeRetrieval(() =>
      Response.json(page([row("req-deduplicated", [log(text)])]))
    );

    await expect(result).resolves.toBe(link);
  });

  test("skips other recipients and returns only the requested recipient link", async () => {
    const secondRecipient = makeWorkspaceE2EAccountRecipient(config, "second");
    const { result } = makeRetrieval(() =>
      Response.json(
        page([
          row("req-second", [
            log(previewE2ELine(magicLink("second"), secondRecipient)),
          ]),
          row("req-main", [
            log(previewE2ELine(magicLink("main"), recipient.toUpperCase())),
          ]),
        ])
      )
    );

    await expect(result).resolves.toBe(magicLink("main"));
  });

  test("searches every nested log in a request row", async () => {
    const logs = Array.from({ length: 120 }, () =>
      log("unrelated runtime log")
    );
    logs.push(log(previewE2ELine(magicLink("nested-after-one-hundred"))));
    const { result } = makeRetrieval(() =>
      Response.json(page([row("req-many-logs", logs)]))
    );

    await expect(result).resolves.toBe(magicLink("nested-after-one-hundred"));
  });

  test("rejects multiple matching links", async () => {
    const { result } = makeRetrieval(() =>
      Response.json(
        page([
          row("req-a", [log(previewE2ELine(magicLink("first")))]),
          row("req-b", [log(previewE2ELine(magicLink("second")))]),
        ])
      )
    );

    await expect(result).rejects.toThrow("multiple preview log entries");
  });

  test("fails closed for request- or log-level truncation", async () => {
    const cases = [
      row("req-request-truncated", [log(previewE2ELine(magicLink("token")))], {
        messageTruncated: true,
      }),
      row("req-log-truncated", [log(previewE2ELine(magicLink("token")), true)]),
    ];

    for (const candidate of cases) {
      const { result } = makeRetrieval(() => Response.json(page([candidate])));
      await expect(result).rejects.toMatchObject({
        _tag: "WorkspaceE2EError",
        diagnosticCode: "auth_delivery_message_invalid",
        message: "Vercel log retrieval matched a truncated preview log entry",
      });
    }
  });

  test("fails closed on malformed history payloads or nested log entries", async () => {
    const malformedJson = makeRetrieval(() => new Response("not json"));
    await expect(malformedJson.result).rejects.toMatchObject({
      _tag: "WorkspaceE2EError",
      diagnosticCode: "auth_delivery_message_invalid",
      message: "Vercel runtime log payload was invalid",
    });

    const malformedEnvelope = makeRetrieval(() => Response.json(null));
    await expect(malformedEnvelope.result).rejects.toMatchObject({
      _tag: "WorkspaceE2EError",
      diagnosticCode: "auth_delivery_message_invalid",
      message: "Vercel runtime log payload was invalid",
    });

    const malformedEntry = makeRetrieval(() =>
      Response.json(page([row("req-invalid", [log(1)])]))
    );
    await expect(malformedEntry.result).rejects.toMatchObject({
      _tag: "WorkspaceE2EError",
      diagnosticCode: "auth_delivery_message_invalid",
      message: "Vercel runtime log payload was invalid",
    });
  });

  test("bounds metadata and history response bodies without exposing payloads", async () => {
    const privatePadding = "private-oversized-response-sentinel";
    const padding = `${privatePadding}${"x".repeat(2 * 1024 * 1024)}`;
    const metadataBody =
      `{"id":"${deployment.id}","ownerId":"${deployment.ownerId}",` +
      `"projectId":"${deployment.projectId}","padding":"${padding}"}`;
    const metadata = makeRetrieval(
      () => Response.json(page([])),
      {},
      new Response(metadataBody)
    );
    const metadataFailure = await captureFailure(metadata.result);
    expect(metadataFailure).toMatchObject({
      _tag: "WorkspaceE2EError",
      diagnosticCode: "auth_delivery_message_retrieve_failed",
      operation: "resolve Vercel preview deployment",
    });
    expect(JSON.stringify(metadataFailure)).not.toContain(privatePadding);

    const historyBody = `{"hasMoreRows":false,"rows":[],"padding":"${padding}"}`;
    const history = makeRetrieval(() => new Response(historyBody));
    const historyFailure = await captureFailure(history.result);
    expect(historyFailure).toMatchObject({
      _tag: "WorkspaceE2EError",
      diagnosticCode: "auth_delivery_message_invalid",
      message: "Vercel runtime log payload was invalid",
    });
    expect(JSON.stringify(historyFailure)).not.toContain(privatePadding);
  });

  test("rejects malformed matching messages and entries without the recipient", async () => {
    const malformedMessage = makeRetrieval(() =>
      Response.json(
        page([
          row("req-broken", [
            log(
              `{"code":"account.magic-link.preview-e2e","recipient":"${recipient}","text":"http`
            ),
          ]),
        ])
      )
    );
    await expect(malformedMessage.result).rejects.toThrow(
      "unreadable preview log entry"
    );

    const noRecipient = makeRetrieval(() =>
      Response.json(
        page([
          row("req-no-recipient", [
            log(previewE2ELine(magicLink("token"), null)),
          ]),
        ])
      )
    );
    await expect(noRecipient.result).rejects.toThrow(
      "unreadable preview log entry"
    );
  });

  test("returns stable baseline ids and excludes stale links across polls", async () => {
    const stale = row("req-baseline", [
      log("boot"),
      log(previewE2ELine(magicLink("stale"))),
    ]);
    const baselineHarness = makeHttpHarness(() => Response.json(page([stale])));
    const baseline = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const previewLogs = yield* resolveWorkspaceE2EPreviewLogs(config);
          return yield* previewLogs.listSyntheticLogEntryIds({
            recipient,
            startedAt: new Date("2026-10-01T12:00:00.000Z"),
          });
        })
      ).pipe(Effect.provide(baselineHarness.layer))
    );
    expect(baseline).toEqual(["req-baseline:1"]);

    const fresh = row("req-fresh", [log(previewE2ELine(magicLink("fresh")))]);
    const retrievalHarness = makeHttpHarness((_request, call) =>
      Response.json(page(call === 0 ? [stale] : [stale, fresh]))
    );
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const previewLogs = yield* resolveWorkspaceE2EPreviewLogs(config);
          return yield* previewLogs.retrieveMagicLink({
            callbackPath,
            excludeLogEntryIds: baseline,
            deadlineAfterMs: 100,
            pollIntervalMs: 5,
            recipient,
            startedAt: new Date("2026-10-01T12:00:00.000Z"),
          });
        })
      ).pipe(Effect.provide(retrievalHarness.layer))
    );
    expect(result).toBe(magicLink("fresh"));
    expect(retrievalHarness.requests).toHaveLength(3);
  });

  test("rejects links outside the immutable host or expected callback", async () => {
    const foreignHost = magicLink("token").replace(
      authOrigin,
      "https://other.vercel.app"
    );
    const foreignCallback = `${authOrigin}/api/auth/magic-link/verify?token=token&callbackURL=${encodeURIComponent("https://evil.example.test/en-US/auth/callback")}`;
    const wrongPath = `${authOrigin}/not-auth/verify?token=token&callbackURL=${encodeURIComponent(callbackPath)}`;
    const missingToken = `${authOrigin}/api/auth/magic-link/verify?callbackURL=${encodeURIComponent(callbackPath)}`;
    for (const invalidLink of [
      foreignHost,
      foreignCallback,
      wrongPath,
      missingToken,
    ]) {
      const { result } = makeRetrieval(() =>
        Response.json(
          page([row("req-invalid-link", [log(previewE2ELine(invalidLink))])])
        )
      );
      await expect(result).rejects.toThrow("exactly one auth link");
    }
  });

  test("redacts the returned link and token immediately", async () => {
    const { result } = makeRetrieval(() =>
      Response.json(
        page([row("req-match", [log(previewE2ELine(magicLink("token")))])])
      )
    );

    await result;
    expect(redact(`link ${magicLink("token")} end`)).toBe(
      "link [redacted] end"
    );
  });

  test("retrieves the sign-in link and code from one preview log line", async () => {
    const link = magicLink("sign-in-email");
    const { result } = makeSignInEmailRetrieval(() =>
      Response.json(
        page([
          row("req-sign-in-email", [
            log(previewE2ELine(`${link}\n \t482913 \t`)),
          ]),
        ])
      )
    );

    await expect(result).resolves.toEqual({ link, code: "482913" });
  });

  test.each([...supportedLocales])(
    "retrieves the sign-in link and code from the rendered %s email",
    async (locale) => {
      const link = magicLink(`rendered-${locale}`);
      const { text } = await Effect.runPromise(
        renderMagicLinkEmail({
          email: recipient,
          url: link,
          locale,
          code: "482913",
        })
      );
      const { result } = makeSignInEmailRetrieval(() =>
        Response.json(
          page([row(`req-rendered-${locale}`, [log(previewE2ELine(text))])])
        )
      );

      await expect(result).resolves.toEqual({ link, code: "482913" });
    }
  );

  test("rejects sign-in emails without a code line", async () => {
    const { result } = makeSignInEmailRetrieval(() =>
      Response.json(
        page([
          row("req-sign-in-no-code", [
            log(previewE2ELine(magicLink("no-code"))),
          ]),
        ])
      )
    );

    await expect(result).rejects.toMatchObject({
      _tag: "WorkspaceE2EError",
      diagnosticCode: "auth_delivery_message_invalid",
      message:
        "Vercel log retrieval did not return exactly one sign-in code for the exact preview",
      operation: "extract preview sign-in code",
    });
  });

  test("rejects sign-in emails with two distinct codes", async () => {
    const body = `${magicLink("multiple-codes")}\n482913\n175604`;
    const { result } = makeSignInEmailRetrieval(() =>
      Response.json(
        page([row("req-sign-in-multiple-codes", [log(previewE2ELine(body))])])
      )
    );

    await expect(result).rejects.toMatchObject({
      _tag: "WorkspaceE2EError",
      diagnosticCode: "auth_delivery_message_invalid",
      message:
        "Vercel log retrieval did not return exactly one sign-in code for the exact preview",
      operation: "extract preview sign-in code",
    });
  });

  test("deduplicates identical repeated sign-in code lines", async () => {
    const link = magicLink("repeated-code");
    const body = `${link}\n482913\n 482913 \t`;
    const { result } = makeSignInEmailRetrieval(() =>
      Response.json(
        page([row("req-sign-in-repeated-code", [log(previewE2ELine(body))])])
      )
    );

    await expect(result).resolves.toEqual({ link, code: "482913" });
  });

  test("redacts the returned sign-in code immediately", async () => {
    const { result } = makeSignInEmailRetrieval(() =>
      Response.json(
        page([
          row("req-sign-in-redacted-code", [
            log(previewE2ELine(`${magicLink("redacted-code")}\n813294`)),
          ]),
        ])
      )
    );

    await result;
    expect(redact("sign-in code 813294 end")).toBe(
      "sign-in code [redacted] end"
    );
  });

  test("does not treat a number embedded in a longer line as a code", async () => {
    const body = `${magicLink("embedded-number")}\nOrder 123456 confirmed`;
    const { result } = makeSignInEmailRetrieval(() =>
      Response.json(
        page([row("req-sign-in-embedded-number", [log(previewE2ELine(body))])])
      )
    );

    await expect(result).rejects.toMatchObject({
      _tag: "WorkspaceE2EError",
      diagnosticCode: "auth_delivery_message_invalid",
      message:
        "Vercel log retrieval did not return exactly one sign-in code for the exact preview",
      operation: "extract preview sign-in code",
    });
  });
});
