import type {
  PostHogDistinctId,
  PostHogEventId,
} from "@deskohub/analytics-posthog/identifiers";
import { temporalInstantToDate } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Context, Effect, Layer, Predicate, Schema } from "effect";
import { previewHostConfiguration } from "../../preview-host-configuration";

/** A server event as PostHog receives it, before the SDK's own fields. */
export interface AnalyticsEventMessage {
  readonly distinctId: PostHogDistinctId;
  readonly event: string;
  readonly properties: Readonly<
    Record<string, string | number | boolean | null>
  >;
  readonly timestamp: Temporal.Instant;
  readonly uuid: PostHogEventId;
}

export interface IAnalyticsEventDelivery {
  /** Hands the event over for delivery. Never fails or waits for PostHog. */
  readonly send: (message: AnalyticsEventMessage) => Effect.Effect<void>;
}

/** Where server events go: PostHog in production, memory in tests. */
export class AnalyticsEventDelivery extends Context.Service<
  AnalyticsEventDelivery,
  IAnalyticsEventDelivery
>()("@deskohub-workspace/analytics/AnalyticsEventDelivery") {
  /** Drops every server event without touching the process's capture client. */
  static Discarding = Layer.sync(this, () => discardingDelivery);

  /**
   * Queues events on the process's PostHog capture client, which `connect`
   * creates on first use, or drops them on installed preview hosts and when
   * `connect` returns none because PostHog isn't configured.
   */
  static layer = (connect: () => AnalyticsCaptureClient | undefined) =>
    Layer.effect(
      this,
      Effect.map(Effect.context<never>(), (services) => {
        if (previewHostConfiguration(services) !== undefined) {
          return discardingDelivery;
        }
        const client = processCaptureClient(connect);
        return client ? makePostHogEventDelivery(client) : discardingDelivery;
      })
    );
}

/** The event a `posthog-node` client's `capture` receives. */
interface CapturedEvent {
  readonly distinctId: string;
  readonly event: string;
  readonly options?: { readonly process_person_profile: boolean };
  readonly properties: Readonly<
    Record<string, string | number | boolean | null>
  >;
  readonly timestamp: Date;
  readonly uuid?: string;
}

/** The part of a `posthog-node` client that delivers events. */
interface PostHogCaptureClient {
  readonly capture: (event: CapturedEvent) => void;
}

/** The part of a `posthog-node` client the process shares for delivery. */
export interface AnalyticsCaptureClient extends PostHogCaptureClient {
  readonly flush: () => Promise<void>;
}

const isEventUuid = Schema.is(Schema.String.check(Schema.isGUID()));

export const makePostHogEventDelivery = (
  client: PostHogCaptureClient
): IAnalyticsEventDelivery => ({
  send: (message) =>
    Effect.try(() => {
      const { $process_person_profile: processPersonProfile, ...properties } =
        message.properties;
      client.capture({
        distinctId: message.distinctId,
        event: message.event,
        options: Predicate.isBoolean(processPersonProfile)
          ? { process_person_profile: processPersonProfile }
          : undefined,
        properties,
        timestamp: temporalInstantToDate(message.timestamp),
        // Occurrence keys correlate local logs. Let the SDK generate the
        // wire UUID when the key has no UUID format.
        uuid: isEventUuid(message.uuid) ? message.uuid : undefined,
      });
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Server analytics event not queued", {
          event: message.event,
          uuid: message.uuid,
          cause,
        })
      )
    ),
});

/** Without a PostHog project, or on an installed preview, server events go nowhere. */
const discardingDelivery: IAnalyticsEventDelivery = {
  send: () => Effect.void,
};

const serverAnalyticsFlushTimeout = "2 seconds";

/**
 * Sends the events the process's capture client still holds, within the
 * post-response deadline. Runs with the telemetry flush every Workspace run
 * gets: after the response, or before a task or work that already runs after
 * the response settles. Installed preview hosts discard server events and
 * never flush the process's ordinary capture client. Never fails: the client
 * logs a failed delivery, and an overdue flush is logged here.
 */
export const flushServerAnalytics: Effect.Effect<void> = Effect.flatMap(
  Effect.context<never>(),
  (services) => {
    if (previewHostConfiguration(services) !== undefined) return Effect.void;
    const client = existingCaptureClient();
    if (!client) return Effect.void;
    return Effect.tryPromise(() => client.flush()).pipe(
      Effect.timeoutOrElse({
        duration: serverAnalyticsFlushTimeout,
        orElse: () =>
          Effect.logWarning(
            "Server analytics flush exceeded its post-response deadline"
          ),
      }),
      // The client's error listener reports delivery failures.
      Effect.ignore
    );
  }
);

/** Whether the running effect's caller flushes once it ends. */
const FlushedAtEnd = Context.Reference<boolean>(
  "@deskohub-workspace/analytics/FlushedAtEnd",
  { defaultValue: () => false }
);

/**
 * Flushes server analytics once `effect` ends, failed or not. A
 * `flushServerAnalyticsUnlessAtEnd` inside it leaves the flush to this one, so
 * a PostHog that doesn't answer is waited for once.
 */
export const flushServerAnalyticsAtEnd = <A, E, R>(
  effect: Effect.Effect<A, E, R>
): Effect.Effect<A, E, R> =>
  effect.pipe(
    Effect.provideService(FlushedAtEnd, true),
    Effect.ensuring(flushServerAnalytics)
  );

/** Flushes now, unless the caller flushes once the running effect ends. */
export const flushServerAnalyticsUnlessAtEnd: Effect.Effect<void> =
  Effect.flatMap(FlushedAtEnd, (atEnd) =>
    atEnd ? Effect.void : flushServerAnalytics
  );

/**
 * One capture client per process, shared by every module instance Next.js
 * loads, so a flush reaches the events any of them queued.
 */
const captureClientKey = Symbol.for(
  "@deskohub-workspace/analytics/capture-client"
);

// Only this module writes the slot, so the annotation checks those writes;
// it trusts, rather than verifies, a value another module instance stored.
type CaptureClientHolder = typeof globalThis & {
  [captureClientKey]?: AnalyticsCaptureClient;
};

const existingCaptureClient = () => {
  const holder: CaptureClientHolder = globalThis;
  return holder[captureClientKey];
};

const processCaptureClient = (
  connect: () => AnalyticsCaptureClient | undefined
) => {
  const holder: CaptureClientHolder = globalThis;
  holder[captureClientKey] ??= connect();
  return holder[captureClientKey];
};
