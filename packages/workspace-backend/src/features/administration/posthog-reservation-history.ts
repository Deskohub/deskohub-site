import {
  PostHogEventId,
  type PostHogProjectId,
} from "@deskohub/analytics-posthog/identifiers";
import {
  type ReservationLifecycleEvent,
  reservationLifecycleEvents,
} from "@deskohub/workspace-domain/features/checkout/reservation-lifecycle-events";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { parseInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { previewHostConfiguration } from "../../shared/preview-host-configuration";
import type { AdministrationTimelineItem } from "./administration-reservation-reads";

const lifecycleEventSchema = Schema.Literals(reservationLifecycleEvents);

const postHogHistoryResponseSchema = Schema.Struct({
  results: Schema.Array(
    Schema.Tuple([
      lifecycleEventSchema,
      Schema.String,
      PostHogEventId,
      Schema.Union([Schema.String, Schema.Null]),
      Schema.Union([Schema.String, Schema.Null]),
    ])
  ),
});

const eventPresentation = {
  "reservation started": {
    event: { source: "reservation", kind: "reservation_held" },
    title: "Reservation held",
    description: "The booking was held for the customer.",
    tone: "neutral",
  },
  "reservation abandoned": {
    event: { source: "reservation", kind: "reservation_cancelled" },
    title: "Reservation cancelled",
    description: "The reservation was cancelled.",
    tone: "warning",
  },
  "reservation completed": {
    event: { source: "reservation", kind: "reservation_confirmed" },
    title: "Reservation confirmed",
    description: "The reservation was confirmed.",
    tone: "positive",
  },
  "reservation fulfilled": {
    event: { source: "reservation", kind: "access_sent" },
    title: "Customer access sent",
    description: "The customer confirmation was sent.",
    tone: "positive",
  },
  "payment started": {
    event: { source: "reservation", kind: "payment_started" },
    title: "Payment started",
    description: "An online payment attempt began.",
    tone: "neutral",
  },
  "payment completed": {
    event: { source: "reservation", kind: "payment_completed" },
    title: "Payment recorded by Deskohub",
    description: "Deskohub recorded the completed payment.",
    tone: "positive",
  },
  "payment abandoned": {
    event: { source: "reservation", kind: "payment_unsuccessful" },
    title: "Payment unsuccessful",
    description: "A payment was cancelled or expired.",
    tone: "warning",
  },
  "payment failed": {
    event: { source: "reservation", kind: "payment_failed" },
    title: "Payment failed",
    description: "An online payment attempt failed.",
    tone: "warning",
  },
} as const satisfies Record<
  ReservationLifecycleEvent,
  Pick<AdministrationTimelineItem, "event" | "title" | "description" | "tone">
>;

export type ReservationHistoryResult =
  | {
      readonly kind: "available";
      readonly items: readonly AdministrationTimelineItem[];
    }
  | { readonly kind: "unavailable" };

const unavailableReservationHistory: ReservationHistoryResult = {
  kind: "unavailable",
};

export type PostHogHistoryConfig = {
  readonly apiKey?: string;
  readonly environment: string;
  readonly host?: string;
  readonly projectId?: PostHogProjectId;
  readonly serviceName: string;
};

export class PostHogHistoryRuntimeConfig extends Context.Service<
  PostHogHistoryRuntimeConfig,
  PostHogHistoryConfig
>()("@deskohub-workspace/administration/PostHogHistoryRuntimeConfig") {}

const reservationHistoryQuery = `
SELECT
  event,
  toString(timestamp),
  uuid,
  properties.payment_attempt_id,
  properties.provider
FROM events
WHERE properties.reservation_id = {reservationId}
  AND properties.\`deployment.environment.name\` = {environment}
  AND properties.\`service.name\` = {serviceName}
  AND event IN (${reservationLifecycleEvents.map((event) => `'${event}'`).join(", ")})
ORDER BY timestamp ASC, uuid ASC
LIMIT 100`;

/** PostHog may return a timestamp without an offset; it is in UTC. */
const normalizePostHogTimestamp = (value: string) =>
  parseInstant(value).pipe(
    Option.orElse(() => parseInstant(`${value}Z`)),
    Option.map((instant) => instant.toString())
  );

export class PostHogReservationHistory extends Context.Service<
  PostHogReservationHistory,
  {
    readonly load: (
      workspaceReservationId: WorkspaceReservationId
    ) => Effect.Effect<ReservationHistoryResult>;
  }
>()("@deskohub-workspace/administration/PostHogReservationHistory") {
  /** Always answers unavailable without reading credentials or contacting PostHog. */
  static Unavailable = Layer.succeed(this, {
    load: () => Effect.succeed(unavailableReservationHistory),
  });

  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const installedAtBuild =
        previewHostConfiguration(yield* Effect.context<never>()) !== undefined;
      const config = yield* PostHogHistoryRuntimeConfig;
      const httpClient = yield* HttpClient.HttpClient;

      const load = Effect.fn("PostHogReservationHistory.load")(function* (
        workspaceReservationId: WorkspaceReservationId
      ) {
        if (
          installedAtBuild ||
          previewHostConfiguration(yield* Effect.context<never>()) !==
            undefined ||
          !config.apiKey ||
          !config.host ||
          !config.projectId
        ) {
          return unavailableReservationHistory;
        }

        const request = HttpClientRequest.post(
          `${config.host.replace(/\/$/, "")}/api/projects/${encodeURIComponent(config.projectId)}/query/`
        ).pipe(
          HttpClientRequest.setHeaders({
            Authorization: `Bearer ${config.apiKey}`,
            "Content-Type": "application/json",
          }),
          HttpClientRequest.bodyJsonUnsafe({
            query: {
              kind: "HogQLQuery",
              query: reservationHistoryQuery,
              values: {
                environment: config.environment,
                reservationId: workspaceReservationId,
                serviceName: config.serviceName,
              },
            },
            refresh: "blocking",
          })
        );

        return yield* httpClient.execute(request).pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap(
            HttpClientResponse.schemaBodyJson(postHogHistoryResponseSchema)
          ),
          Effect.map(({ results }) => ({
            kind: "available" as const,
            items: results.flatMap(([event, occurredAt, uuid]) =>
              normalizePostHogTimestamp(occurredAt).pipe(
                Option.map((normalizedTime) => ({
                  id: `posthog-${uuid}`,
                  ...eventPresentation[event],
                  occurredAt: normalizedTime,
                })),
                Option.toArray
              )
            ),
          })),
          Effect.timeout("5 seconds"),
          Effect.catch((cause) =>
            Effect.logWarning("Additional reservation history unavailable", {
              cause,
              workspaceReservationId,
            }).pipe(Effect.as(unavailableReservationHistory))
          )
        );
      });

      return { load };
    })
  );
}

export const mergeReservationHistory = ({
  durable,
  history,
}: {
  readonly durable: readonly AdministrationTimelineItem[];
  readonly history: ReservationHistoryResult;
}) => {
  const durableTitles = new Set(durable.map(({ title }) => title));
  const additional =
    history.kind === "available"
      ? history.items.filter(({ title }) => !durableTitles.has(title))
      : [];
  return [...durable, ...additional].toSorted((left, right) =>
    left.occurredAt.localeCompare(right.occurredAt)
  );
};
