import { afterEach, describe, expect, test } from "bun:test";
import {
  PostHogDistinctId,
  PostHogEventId,
} from "@deskohub/analytics-posthog/identifiers";
import { Effect } from "effect";
import {
  type AnalyticsCaptureClient,
  AnalyticsEventDelivery,
} from "./analytics-event-delivery.service";

// No event reaches PostHog: the capture client is a fake that records what
// the delivery hands it.
type CapturedEvent = Parameters<AnalyticsCaptureClient["capture"]>[0];
let connections = 0;
const capturedEvents: CapturedEvent[] = [];
const connectFakeClient = (): AnalyticsCaptureClient => {
  connections += 1;
  return {
    capture: (event) => void capturedEvents.push(event),
    flush: () => Promise.resolve(),
  };
};

const captureClientKey = Symbol.for(
  "@deskohub-workspace/analytics/capture-client"
);

const message = {
  distinctId: PostHogDistinctId.make("synthetic-visitor"),
  event: "synthetic event",
  properties: { source: "test" },
  timestamp: Temporal.Instant.from("2026-06-01T10:00:00Z"),
  uuid: PostHogEventId.make("00000000-0000-4000-8000-000000000001"),
};

const sendThroughDelivery = (
  connect: () => AnalyticsCaptureClient | undefined
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const delivery = yield* AnalyticsEventDelivery;
      yield* delivery.send(message);
    }).pipe(Effect.provide(AnalyticsEventDelivery.layer(connect)))
  );

afterEach(() => {
  Reflect.deleteProperty(globalThis, captureClientKey);
  connections = 0;
  capturedEvents.length = 0;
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
});
