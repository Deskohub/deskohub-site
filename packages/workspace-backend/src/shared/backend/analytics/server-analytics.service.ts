import {
  PostHogDistinctId,
  PostHogEventId,
  type PostHogSessionId,
} from "@deskohub/analytics-posthog/identifiers";
import { WORKSPACE_SITE_TIME_ZONE } from "@deskohub/workspace-admin-api/site-time-zone";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { getPostHogAccountDistinctId } from "@deskohub/workspace-domain/features/account/posthog-account-distinct-id";
import {
  localDateTimeToInstant,
  temporalInstantToPlainDate,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { Context, Effect, Layer, Option, Predicate } from "effect";
import { collectSpanMetadata } from "../observability/span-metadata";
import {
  AnalyticsEventDelivery,
  type AnalyticsEventMessage,
} from "./analytics-event-delivery.service";

type ServerEventProperty = string | number | boolean | null;

/** An event's own properties; undefined values are not sent. */
export type ServerEventProperties = Readonly<
  Record<string, ServerEventProperty | undefined>
>;

/**
 * Whom a server event is about. The subject decides the event's distinct ID,
 * its occurrence key, the request context it carries, and whether PostHog
 * processes a person for it: only an account's events do.
 *
 * The occurrence key correlates local logs. PostHog doesn't merge events by
 * it: the SDK gives each capture its own UUID, so a caller that captures the
 * same occurrence twice is counted twice.
 */
type ServerEventSubject =
  /**
   * A Workspace record, the distinct ID of all its events. `occurrenceId`
   * names the record itself or one of its parts. Carries the request's agent
   * traffic, whatever the visitor's consent.
   */
  | {
      readonly kind: "record";
      readonly recordId: string;
      readonly occurrenceId: string;
    }
  /**
   * A customer account's person, the distinct ID the browser identifies the
   * signed-in account as, for an event the account's analytics consent links
   * to it. `occurrenceId` is as for a record. Carries the request's agent
   * traffic but never the visitor's session, since the
   * event may be captured outside the account's own request.
   */
  | {
      readonly kind: "account";
      readonly accountId: CustomerAccountId;
      readonly occurrenceId: string;
    }
  /**
   * The consented visitor of the request being served, with its session.
   * Without one, such as without analytics consent or outside a request, the
   * event isn't sent. `occurrenceId` and `result` name the occurrence.
   */
  | {
      readonly kind: "visitor";
      readonly occurrenceId: string;
      readonly result: string;
    }
  /**
   * No one: a random distinct ID and UUID per event, so no two events link.
   * Carries the given agent traffic.
   */
  | {
      readonly kind: "anonymous";
      /** The event properties that report the agent traffic. */
      readonly agentTraffic: ServerEventProperties;
    }
  /**
   * No one, for an event our own records and logs could match to someone: a
   * random distinct ID and UUID per event, without the request's agent traffic
   * or trace, and with the Prague day instead of the time. PostHog still stores
   * when it received the event, so a match by that time stays possible.
   */
  | { readonly kind: "unlinked" };

export interface ServerEvent {
  readonly name: string;
  readonly subject: ServerEventSubject;
  readonly properties: ServerEventProperties;
  readonly timestamp: Temporal.Instant;
}

export interface IServerAnalytics {
  /**
   * Sends `event` under its subject's identity policy, with the deployment and
   * service fields and, unless it is unlinked, the trace fields. Best effort:
   * never fails, and never waits for PostHog.
   */
  readonly capture: (event: ServerEvent) => Effect.Effect<void>;
}

/** The deployment fields every server event carries. */
export class ServerAnalyticsDeployment extends Context.Service<
  ServerAnalyticsDeployment,
  {
    readonly environment: string;
    readonly serviceName: string;
    readonly serviceNamespace: string;
  }
>()("@deskohub-workspace/analytics/ServerAnalyticsDeployment") {}

/** A consented visitor's PostHog identity; empty for an anonymous visitor. */
interface ServerEventVisitor {
  readonly distinctId?: PostHogDistinctId;
  readonly sessionId?: PostHogSessionId;
}

/**
 * What the host knows about the request being served, read when an event is
 * captured, so it reflects the capturing fiber's request.
 */
export class ServerEventRequestContext extends Context.Service<
  ServerEventRequestContext,
  {
    /** The event properties that report the request's agent traffic. */
    readonly agentTraffic: Effect.Effect<ServerEventProperties>;
    /** The request's consented visitor; empty outside any request. */
    readonly visitor: Effect.Effect<ServerEventVisitor>;
  }
>()("@deskohub-workspace/analytics/ServerEventRequestContext") {}

/**
 * The server's analytics capture. Feature modules wrap it in typed domain
 * operations, so a caller can't pass another identifier through; don't call
 * it from outside one.
 */
export class ServerAnalytics extends Context.Service<
  ServerAnalytics,
  IServerAnalytics
>()("@deskohub-workspace/analytics/ServerAnalytics") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const config = yield* ServerAnalyticsDeployment;
      const delivery = yield* AnalyticsEventDelivery;
      const request = yield* ServerEventRequestContext;

      const capture = Effect.fn("ServerAnalytics.capture")(
        function* (event: ServerEvent) {
          const addressed = yield* addressEvent(event, request);
          if (Option.isNone(addressed)) return;

          const spanMetadata =
            event.subject.kind === "unlinked" ? {} : yield* collectSpanMetadata;
          yield* delivery.send({
            ...addressed.value,
            properties: sentProperties({
              ...addressed.value.properties,
              ...spanMetadata,
              "deployment.environment.name": config.environment,
              "service.name": config.serviceName,
              "service.namespace": config.serviceNamespace,
            }),
          });
        },
        // Payment, webhook, and fulfillment work captures on its way: a
        // defect here must not fail it.
        (effect, event) =>
          Effect.catchDefect(effect, (cause) =>
            Effect.logWarning("Server analytics event not captured", {
              event: event.name,
              cause,
            })
          )
      );

      return { capture };
    })
  );
}

type AddressedEvent = Omit<AnalyticsEventMessage, "properties"> & {
  readonly properties: ServerEventProperties;
};

/** The event's identity and context under its subject's policy. */
const addressEvent = (
  event: ServerEvent,
  request: ServerEventRequestContext["Service"]
): Effect.Effect<Option.Option<AddressedEvent>> => {
  const { subject } = event;
  switch (subject.kind) {
    case "record":
      return Effect.map(request.agentTraffic, (agentTraffic) =>
        Option.some({
          distinctId: PostHogDistinctId.make(subject.recordId),
          event: event.name,
          properties: {
            ...event.properties,
            ...agentTraffic,
            $process_person_profile: false,
          },
          timestamp: event.timestamp,
          uuid: PostHogEventId.make(`${subject.occurrenceId}:${event.name}`),
        })
      );
    case "account":
      return Effect.map(request.agentTraffic, (agentTraffic) =>
        Option.some({
          distinctId: getPostHogAccountDistinctId(subject.accountId),
          event: event.name,
          properties: {
            ...event.properties,
            ...agentTraffic,
          },
          timestamp: event.timestamp,
          uuid: PostHogEventId.make(`${subject.occurrenceId}:${event.name}`),
        })
      );
    case "visitor":
      return Effect.gen(function* () {
        // Work outside any request serves no visitor.
        const { distinctId, sessionId } = yield* request.visitor;
        if (!distinctId) return Option.none();

        const agentTraffic = yield* request.agentTraffic;
        return Option.some({
          distinctId,
          event: event.name,
          properties: {
            ...event.properties,
            ...agentTraffic,
            $process_person_profile: false,
            ...(sessionId !== undefined && { $session_id: sessionId }),
          },
          timestamp: event.timestamp,
          uuid: PostHogEventId.make(
            `${subject.occurrenceId}:${event.name}:${subject.result}`
          ),
        });
      });
    case "anonymous":
    case "unlinked":
      return Effect.sync(() =>
        Option.some({
          distinctId: PostHogDistinctId.make(crypto.randomUUID()),
          event: event.name,
          properties: {
            ...event.properties,
            ...(subject.kind === "anonymous" && subject.agentTraffic),
            $process_person_profile: false,
          },
          timestamp:
            subject.kind === "unlinked"
              ? noonOfPragueDay(event.timestamp)
              : event.timestamp,
          uuid: PostHogEventId.make(crypto.randomUUID()),
        })
      );
  }
};

/**
 * The instant that stands for a whole Prague day. Noon falls on the same date
 * in UTC, and within the 23 hours PostHog accepts an event ahead of its clock.
 */
const noonOfPragueDay = (instant: Temporal.Instant) => {
  const day = temporalInstantToPlainDate({
    instant,
    timeZone: WORKSPACE_SITE_TIME_ZONE,
  });
  return localDateTimeToInstant({
    dateTime: `${day}T12:00`,
    timeZone: WORKSPACE_SITE_TIME_ZONE,
  });
};

/** Only scalar values are sent; anything else, undefined included, is not. */
const isSentProperty = (
  entry: [string, ServerEventProperty | undefined]
): entry is [string, ServerEventProperty] => {
  const [, value] = entry;
  return (
    value === null ||
    Predicate.isString(value) ||
    Predicate.isNumber(value) ||
    Predicate.isBoolean(value)
  );
};

const sentProperties = (
  properties: ServerEventProperties
): AnalyticsEventMessage["properties"] =>
  Object.fromEntries(Object.entries(properties).filter(isSentProperty));
