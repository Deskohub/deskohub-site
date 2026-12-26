import type { AnalyticsCaptureClient } from "@deskohub/workspace-backend/shared/backend/analytics/analytics-event-delivery.service";

type CapturedEvent = Parameters<AnalyticsCaptureClient["capture"]>[0];

const clientKey = Symbol.for("@deskohub-workspace/analytics/capture-client");

/**
 * Stands in for the process's PostHog client, which the website and the
 * backend share. `flushed` holds how many events each flush sent on.
 */
export const recordCapturedAnalytics = () => {
  const captured: CapturedEvent[] = [];
  const flushed: number[] = [];
  const previousClient: unknown = Reflect.get(globalThis, clientKey);
  Reflect.set(globalThis, clientKey, {
    capture: (event) => {
      captured.push(event);
    },
    flush: async () => {
      flushed.push(captured.length);
    },
  } satisfies AnalyticsCaptureClient);
  return {
    captured,
    flushed,
    clear: () => {
      captured.length = 0;
      flushed.length = 0;
    },
    restore: () => {
      Reflect.set(globalThis, clientKey, previousClient);
    },
  };
};
