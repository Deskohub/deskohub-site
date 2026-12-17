import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { trace } from "@opentelemetry/api";
import {
  BatchLogRecordProcessor,
  LoggerProvider,
  type LogRecordExporter,
  type ReadableLogRecord,
} from "@opentelemetry/sdk-logs";
import {
  BasicTracerProvider,
  BatchSpanProcessor,
  InMemorySpanExporter,
} from "@opentelemetry/sdk-trace-base";
import { Effect } from "effect";

// A synthetic project token and the opt-in turn PostHog logging on in the
// test process's development environment; nothing is exported because no
// test emits a record through the provider.
process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN = "synthetic-project-token";
process.env.POSTHOG_LOGS_EXPORT = "always";
process.env.NEXT_PUBLIC_POSTHOG_HOST ??= "https://posthog.example";
// Spans stay with Vercel's automatic exporters: a development deployment
// on Vercel, whatever trace opt-in the caller's environment sets.
delete process.env.WORKSPACE_DEPLOYMENT_STAGE;
process.env.VERCEL_ENV = "development";
process.env.POSTHOG_TRACES_EXPORT = "production-only";
delete process.env.WORKSPACE_RUNTIME_HOST;

type WorkspaceTelemetry = typeof import("./workspace-telemetry");

// Next.js evaluates the module once for `instrumentation.ts` and again for
// the app bundles; a query string gives Bun a second instance the same way.
const instrumentationInstance: WorkspaceTelemetry = await import(
  "./workspace-telemetry"
);
const appInstanceSpecifier = "./workspace-telemetry?app-bundle";
const appInstance: WorkspaceTelemetry = await import(appInstanceSpecifier);

afterAll(() => instrumentationInstance.workspaceLoggerProvider()?.shutdown());

describe("workspaceLoggerProvider", () => {
  test("gives every module instance the one provider the process built", () => {
    expect(appInstance).not.toBe(instrumentationInstance);

    const provider = instrumentationInstance.workspaceLoggerProvider();

    expect(provider).toBeInstanceOf(LoggerProvider);
    expect(appInstance.workspaceLoggerProvider()).toBe(provider);
  });
});

describe("workspaceOTelRegistration", () => {
  test("registers the Workspace identity with a single automatic exporter placeholder at the end", () => {
    const { attributes, serviceName, spanProcessors } =
      instrumentationInstance.workspaceOTelRegistration();

    expect(serviceName).toBe("deskohub-workspace");
    expect(attributes).toEqual({ "service.namespace": "deskohub" });
    expect(spanProcessors.at(-1)).toBe("auto");
    expect(
      spanProcessors.filter((processor) => processor === "auto")
    ).toHaveLength(1);
  });
});

describe("flushWorkspaceTraces", () => {
  test("resolves without a registered SDK", async () => {
    await expect(appInstance.flushWorkspaceTraces()).resolves.toBeUndefined();
  });

  test.each([
    ["the SDK directly", false],
    ["a proxy from another bundle", true],
  ] as const)(
    "flushes spans through %s before the batch timer fires",
    async (_, throughProxy) => {
      const exporter = new InMemorySpanExporter();
      const provider = new BasicTracerProvider({
        spanProcessors: [
          new BatchSpanProcessor(exporter, { scheduledDelayMillis: 60_000 }),
        ],
      });
      // The global proxy was created by a different copy of the OTel API.
      const proxy = {
        getTracer: provider.getTracer.bind(provider),
        getDelegate: () => provider,
      };
      const registered = spyOn(trace, "getTracerProvider").mockReturnValue(
        throughProxy ? proxy : provider
      );
      try {
        const span = trace.getTracer("test").startSpan("workspace.probe");
        span.end();
        expect(exporter.getFinishedSpans()).toHaveLength(0);

        await appInstance.flushWorkspaceTraces();

        expect(
          exporter.getFinishedSpans().map((item) => item.spanContext().spanId)
        ).toEqual([span.spanContext().spanId]);
      } finally {
        registered.mockRestore();
        await provider.shutdown();
      }
    }
  );
});

describe("flushWorkspaceLogs", () => {
  test("passes the deadline to the SDK flush", async () => {
    const previous = Reflect.get(
      globalThis,
      instrumentationInstance.workspaceTelemetryHandle
    );
    let options: unknown;
    Reflect.set(globalThis, instrumentationInstance.workspaceTelemetryHandle, {
      loggerProvider: {
        forceFlush: (value: Parameters<LoggerProvider["forceFlush"]>[0]) => {
          options = value;
          return Promise.resolve();
        },
      },
    });
    try {
      await Effect.runPromise(instrumentationInstance.flushWorkspaceLogs);
      expect(options).toEqual({ timeoutMillis: 2000 });
    } finally {
      Reflect.set(
        globalThis,
        instrumentationInstance.workspaceTelemetryHandle,
        previous
      );
    }
  });

  test("exports what was logged during another module instance's export", async () => {
    const exported: string[] = [];
    let releaseExport: () => void = () => undefined;
    const exportReleased = new Promise<void>((resolve) => {
      releaseExport = resolve;
    });
    const { promise: firstExportStarted, resolve: startFirstExport } =
      Promise.withResolvers<void>();
    // Holds the first export open, as a slow PostHog response would.
    const exporter: LogRecordExporter = {
      export: (records: ReadableLogRecord[], done) => {
        exported.push(...records.map(({ body }) => String(body)));
        startFirstExport();
        // 0 is the SDK's success result code.
        exportReleased.then(() => done({ code: 0 }));
      },
      forceFlush: () => exportReleased,
      shutdown: () => Promise.resolve(),
    };
    const loggerProvider = new LoggerProvider({
      processors: [
        new BatchLogRecordProcessor({
          exporter,
          scheduledDelayMillis: 60_000,
        }),
      ],
    });
    const previous = Reflect.get(
      globalThis,
      instrumentationInstance.workspaceTelemetryHandle
    );
    Reflect.set(globalThis, instrumentationInstance.workspaceTelemetryHandle, {
      loggerProvider,
    });

    try {
      const logger = loggerProvider.getLogger("test");
      logger.emit({ body: "first request" });
      const first = Effect.runPromise(
        instrumentationInstance.flushWorkspaceLogs
      );
      await firstExportStarted;
      logger.emit({ body: "second request" });
      const second = Effect.runPromise(appInstance.flushWorkspaceLogs);
      releaseExport();
      await Promise.all([first, second]);

      expect(exported).toEqual(["first request", "second request"]);
    } finally {
      Reflect.set(
        globalThis,
        instrumentationInstance.workspaceTelemetryHandle,
        previous
      );
      await loggerProvider.shutdown();
    }
  });
});
