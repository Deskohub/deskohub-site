import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  PostHogDistinctId,
  PostHogEventId,
} from "@deskohub/analytics-posthog/identifiers";
import { Effect, Layer, Logger, References } from "effect";
import { previewExternalProviders } from "../../preview-external-providers";
import { bindingFor, runtimeFor } from "../../preview-runtime.test-utils";
import { previewTaskPublication } from "../queue/preview-task-publication";
import {
  type AnalyticsCaptureClient,
  AnalyticsEventDelivery,
  type AnalyticsEventMessage,
  flushServerAnalytics,
  flushServerAnalyticsAtEnd,
  flushServerAnalyticsUnlessAtEnd,
  makePostHogEventDelivery,
} from "./analytics-event-delivery.service";
import {
  forgedUndefinedPublication,
  malformedProviders,
  malformedPublication,
  otherPreviewMarkers,
} from "./preview-analytics.test-utils";

// No event reaches PostHog: the capture client is a fake that records what
// the delivery hands it.
type CapturedEvent = Parameters<AnalyticsCaptureClient["capture"]>[0];
let connections = 0;
let flushes = 0;
const capturedEvents: CapturedEvent[] = [];
const connectFakeClient = (): AnalyticsCaptureClient => {
  connections += 1;
  return {
    capture: (event) => void capturedEvents.push(event),
    flush: async () => {
      flushes += 1;
    },
  };
};

const captureClientKey = Symbol.for(
  "@deskohub-workspace/analytics/capture-client"
);

const makeMessage = (
  event: string,
  uuid = "00000000-0000-4000-8000-000000000001"
): AnalyticsEventMessage => ({
  distinctId: PostHogDistinctId.make("synthetic-visitor"),
  event,
  properties: { source: "test" },
  timestamp: Temporal.Instant.from("2026-06-01T10:00:00Z"),
  uuid: PostHogEventId.make(uuid),
});

const message = makeMessage("synthetic event");

const sendThroughDelivery = (
  connect: () => AnalyticsCaptureClient | undefined,
  eventMessage: AnalyticsEventMessage = message,
  hostContext: Layer.Layer<never> = Layer.empty
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const delivery = yield* AnalyticsEventDelivery;
      yield* delivery.send(eventMessage);
    }).pipe(
      Effect.provide(
        AnalyticsEventDelivery.layer(connect).pipe(
          Layer.provideMerge(hostContext)
        )
      )
    )
  );

let globalFetch: ReturnType<typeof spyOn>;

beforeEach(() => {
  globalFetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      () => Promise.reject(new Error("the global fetch must stay unused")),
      { preconnect: globalThis.fetch.preconnect }
    )
  );
});

afterEach(() => {
  const fetchCalls = globalFetch.mock.calls.length;
  globalFetch.mockRestore();
  Reflect.deleteProperty(globalThis, captureClientKey);
  connections = 0;
  flushes = 0;
  capturedEvents.length = 0;
  expect(fetchCalls).toBe(0);
});

describe("AnalyticsEventDelivery.layer", () => {
  test("drops events without a PostHog project", async () => {
    await sendThroughDelivery(() => undefined);

    expect(capturedEvents).toEqual([]);
  });

  test("queues every event on one capture client for the process", async () => {
    await sendThroughDelivery(connectFakeClient);
    await sendThroughDelivery(connectFakeClient);

    expect(connections).toBe(1);
    expect(capturedEvents).toHaveLength(2);
    expect(capturedEvents[0]).toMatchObject({
      distinctId: message.distinctId,
      event: message.event,
      uuid: message.uuid,
    });
  });

  test("discards events and skips global flushes on installed previews even after warming the ordinary client", async () => {
    const apiRuntime = runtimeFor(1878, "api");
    const workerRuntime = runtimeFor(18780, "tasks-worker");
    const previewMarkers: readonly (readonly [string, Layer.Layer<never>])[] = [
      [
        "valid api providers",
        previewExternalProviders({
          binding: bindingFor(apiRuntime),
          role: "api",
        }),
      ],
      [
        "valid worker providers",
        previewExternalProviders({
          binding: bindingFor(workerRuntime),
          role: "tasks-worker",
        }),
      ],
      ...otherPreviewMarkers(),
    ];

    // Warm the ordinary process capture client first.
    await sendThroughDelivery(
      connectFakeClient,
      makeMessage("ordinary warm-up")
    );
    await Effect.runPromise(flushServerAnalytics);
    expect(connections).toBe(1);
    expect(flushes).toBe(1);
    expect(capturedEvents.map(({ event }) => event)).toEqual([
      "ordinary warm-up",
    ]);

    let previewConnectAttempts = 0;
    const previewConnect = () => {
      previewConnectAttempts += 1;
      return connectFakeClient();
    };

    // Interleave every preview marker shape with ordinary delivery and flushes.
    for (const [label, marker] of previewMarkers) {
      await sendThroughDelivery(
        previewConnect,
        makeMessage(`preview:${label}`),
        marker
      );
      await Effect.runPromise(
        Effect.void.pipe(
          Effect.andThen(flushServerAnalytics),
          Effect.andThen(flushServerAnalyticsUnlessAtEnd),
          flushServerAnalyticsAtEnd,
          Effect.provide(marker)
        )
      );
    }

    // Interleave concurrent previews and ordinary deliveries.
    await Promise.all([
      ...previewMarkers.map(([label, marker]) =>
        sendThroughDelivery(
          previewConnect,
          makeMessage(`concurrent-preview:${label}`),
          marker
        )
      ),
      sendThroughDelivery(
        connectFakeClient,
        makeMessage("ordinary concurrent")
      ),
      Effect.runPromise(flushServerAnalyticsAtEnd(Effect.void)),
    ]);

    await sendThroughDelivery(connectFakeClient, makeMessage("ordinary after"));

    expect(previewConnectAttempts).toBe(0);
    expect(connections).toBe(1);
    expect(flushes).toBe(2);
    expect(capturedEvents.map(({ event }) => event)).toEqual([
      "ordinary warm-up",
      "ordinary concurrent",
      "ordinary after",
    ]);
  });

  test("never initializes the process capture client from an installed preview before the first ordinary run", async () => {
    const runtime = runtimeFor(1878, "api");
    let previewConnectAttempts = 0;
    const previewConnect = () => {
      previewConnectAttempts += 1;
      return connectFakeClient();
    };

    for (const marker of [
      previewExternalProviders({ binding: bindingFor(runtime), role: "api" }),
      previewExternalProviders(undefined),
      malformedProviders(),
      previewTaskPublication(undefined),
      malformedPublication(),
      forgedUndefinedPublication(),
    ]) {
      await sendThroughDelivery(
        previewConnect,
        makeMessage("cold preview"),
        marker
      );
    }

    expect(previewConnectAttempts).toBe(0);
    expect(Reflect.get(globalThis, captureClientKey)).toBeUndefined();
    expect(capturedEvents).toEqual([]);

    // The first ordinary run still connects and delivers normally.
    await sendThroughDelivery(connectFakeClient, makeMessage("first ordinary"));

    expect(connections).toBe(1);
    expect(capturedEvents.map(({ event }) => event)).toEqual([
      "first ordinary",
    ]);
  });

  test("preserves explicitly injected recording and PostHog delivery layers on installed previews", async () => {
    const runtime = runtimeFor(1878, "api");
    const previewHost = previewExternalProviders({
      binding: bindingFor(runtime),
      role: "api",
    });
    const recordedMessages: AnalyticsEventMessage[] = [];
    const injectedClientEvents: CapturedEvent[] = [];

    await Effect.runPromise(
      Effect.flatMap(AnalyticsEventDelivery, (delivery) =>
        delivery.send(makeMessage("explicit recording"))
      ).pipe(
        Effect.provide(
          Layer.succeed(AnalyticsEventDelivery, {
            send: (eventMessage) =>
              Effect.sync(() => void recordedMessages.push(eventMessage)),
          }).pipe(Layer.provideMerge(previewHost))
        )
      )
    );

    await Effect.runPromise(
      Effect.flatMap(AnalyticsEventDelivery, (delivery) =>
        delivery.send(makeMessage("explicit client"))
      ).pipe(
        Effect.provide(
          Layer.succeed(
            AnalyticsEventDelivery,
            makePostHogEventDelivery({
              capture: (event) => void injectedClientEvents.push(event),
            })
          ).pipe(Layer.provideMerge(previewHost))
        )
      )
    );

    expect(recordedMessages.map(({ event }) => event)).toEqual([
      "explicit recording",
    ]);
    expect(injectedClientEvents.map(({ event }) => event)).toEqual([
      "explicit client",
    ]);
    expect(Reflect.get(globalThis, captureClientKey)).toBeUndefined();
  });

  test("logs no payload properties when an injected capture client fails and logs nothing when discarding", async () => {
    const warnings: unknown[] = [];
    const captureLogger = Logger.layer([
      Logger.make(({ logLevel, message: logMessage, fiber }) => {
        if (logLevel === "Warn") {
          warnings.push({
            logMessage,
            annotations: fiber.getRef(References.CurrentLogAnnotations),
          });
        }
      }),
    ]);

    await Effect.runPromise(
      Effect.flatMap(AnalyticsEventDelivery, (delivery) =>
        delivery.send({
          ...makeMessage("failing capture"),
          properties: { sensitive_marker: "must-not-appear-in-logs" },
        })
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(
              AnalyticsEventDelivery,
              makePostHogEventDelivery({
                capture: () => {
                  throw new Error("synthetic capture error");
                },
              })
            ),
            captureLogger
          )
        )
      )
    );

    expect(warnings).toHaveLength(1);
    expect(JSON.stringify(warnings)).not.toContain("must-not-appear-in-logs");

    warnings.length = 0;
    await Effect.runPromise(
      Effect.flatMap(AnalyticsEventDelivery, (delivery) =>
        delivery.send(makeMessage("discarded preview event"))
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            AnalyticsEventDelivery.layer(connectFakeClient).pipe(
              Layer.provideMerge(previewExternalProviders(undefined))
            ),
            captureLogger
          )
        )
      )
    );

    expect(warnings).toEqual([]);
  });
});
