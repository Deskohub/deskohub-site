import { expect, spyOn, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { context, ROOT_CONTEXT, trace } from "@opentelemetry/api";
import { BasicTracerProvider } from "@opentelemetry/sdk-trace-base";
import { Cause, Effect } from "effect";
import { createCensoredOtelLogger } from "./censorship";
import {
  createPostHogLoggerProvider,
  createWorkspaceOTelRegistration,
} from "./telemetry-sinks";

// Next checks the render's async context when Date.now() is called. The
// transport reads it to set a retry deadline, even on a successful export.
const prerender = new AsyncLocalStorage<"first" | "page">();

// Run only the SDK's batch timers immediately. Keeping real timers matters
// because Bun's fake clock discards the scheduling context.
const immediateBatchTimers = () => {
  const schedule = globalThis.setTimeout;
  return spyOn(globalThis, "setTimeout").mockImplementation(
    Object.assign(
      <A extends unknown[]>(
        callback: (...args: A) => void,
        _delay?: number,
        ...args: A
      ) => schedule(callback, 0, ...args),
      schedule
    )
  );
};

test.each(["timer", "full batch", "flush", "shutdown"] as const)(
  "%s sends traces and logs without reading the clock in the page prerender",
  async (dispatch) => {
    const delivered = Promise.withResolvers<void>();
    const received = new Map<string, string>();
    let requests = 0;
    const collector = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        requests++;
        received.set(new URL(request.url).pathname, await request.text());
        if (received.size === 2) delivered.resolve();
        return new Response(null, { status: 200 });
      },
    });
    const settings = {
      deploymentEnvironment: "production",
      posthogHost: collector.url.origin,
      posthogProjectToken: "synthetic-project-token",
    };
    // A provider can be initialized lazily by the first render during a build.
    const registration = prerender.run("first", () =>
      createWorkspaceOTelRegistration(settings)
    );
    const traces = new BasicTracerProvider({
      spanProcessors: registration.spanProcessors.filter(
        (processor) => processor !== "auto"
      ),
    });
    const logs = prerender.run("first", () =>
      createPostHogLoggerProvider(settings)
    );
    if (!logs) throw new Error("Missing test log provider");
    // At 256 spans and 512 records the processors send immediately.
    const spanCount = dispatch === "full batch" ? 256 : 1;
    const tracer = traces.getTracer("test");
    const probe = () =>
      tracer.startSpan("workspace.probe", {
        attributes: { "customer.note": "private-marker" },
      });
    const span = probe();
    const rest = Array.from({ length: spanCount - 1 }, probe);
    const logger = logs.getLogger("test");
    const censored = Effect.runSync(createCensoredOtelLogger(logs));
    const fiber = Effect.runSync(Effect.withFiber(Effect.succeed));
    const date = new Date("2026-01-01T00:00:00Z");
    expect(logger.enabled()).toBe(true);
    let renderClockReads = 0;
    const shutdown = () => Promise.all([traces.shutdown(), logs.shutdown()]);
    const now = Date.now;
    const clock = spyOn(Date, "now").mockImplementation(() => {
      if (prerender.getStore()) renderClockReads++;
      return now();
    });
    try {
      await prerender.run("page", async () => {
        const timer = dispatch === "timer" ? immediateBatchTimers() : undefined;
        try {
          span.end();
          for (const other of rest) other.end();
          const active = spyOn(context, "active").mockImplementation(() =>
            prerender.getStore() === "page"
              ? trace.setSpan(ROOT_CONTEXT, span)
              : ROOT_CONTEXT
          );
          try {
            // The final record comes from the censored logger below.
            for (let i = 1; i < spanCount * 2; i++) {
              logger.emit({ body: "linked-record" });
            }
          } finally {
            active.mockRestore();
          }
          censored.log({
            cause: Cause.empty,
            date,
            fiber,
            logLevel: "Info",
            message: { event: "prerender-log", token: "private-marker" },
          });
        } finally {
          timer?.mockRestore();
        }
        if (dispatch === "timer" || dispatch === "full batch")
          await delivered.promise;
        if (dispatch === "flush")
          await Promise.all([traces.forceFlush(), logs.forceFlush()]);
        if (dispatch === "shutdown") await shutdown();
        expect(prerender.getStore()).toBe("page");
      });
      expect(requests).toBe(2);
      expect(
        received.get("/i/v1/traces")?.match(/"workspace\.probe"/g)
      ).toHaveLength(spanCount);
      expect(received.get("/i/v1/traces")).not.toContain("private-marker");
      expect(received.get("/i/v1/logs")).toContain("prerender-log");
      expect(
        received.get("/i/v1/logs")?.match(/"linked-record"/g)
      ).toHaveLength(spanCount * 2 - 1);
      expect(received.get("/i/v1/logs")).not.toContain("private-marker");
      expect(received.get("/i/v1/logs")).toContain(span.spanContext().spanId);
      expect(renderClockReads).toBe(0);
    } finally {
      clock.mockRestore();
      if (dispatch !== "shutdown") await shutdown();
      await collector.stop(true);
    }
  }
);
