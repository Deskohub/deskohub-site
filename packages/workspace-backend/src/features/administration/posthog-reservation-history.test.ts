import { afterEach, describe, expect, test } from "bun:test";
import { PostHogProjectId } from "@deskohub/analytics-posthog/identifiers";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Effect, Layer, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import {
  mergeReservationHistory,
  PostHogHistoryRuntimeConfig,
  PostHogReservationHistory,
} from "./posthog-reservation-history";

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const originalFetch = globalThis.fetch;
const reservationId = workspaceReservationIdSchema.make("reservation-id");

describe("PostHog reservation history", () => {
  test("uses a parameterized scoped query and decodes approved fields", async () => {
    let capturedBody: unknown;
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        capturedBody = await request.clone().json();
        return Response.json({
          results: [
            [
              "payment started",
              "2026-08-04T12:30:00.000",
              "event-uuid",
              "attempt-id",
              "nexi",
            ],
          ],
        });
      },
      { preconnect: originalFetch.preconnect }
    );
    const layer = PostHogReservationHistory.Default.pipe(
      Layer.provide(
        Layer.succeed(PostHogHistoryRuntimeConfig, {
          apiKey: "test-key",
          environment: "preview",
          host: "https://eu.posthog.test",
          projectId: PostHogProjectId.make("42"),
          serviceName: "deskohub-workspace",
        })
      ),
      Layer.provide(FetchHttpClient.layer)
    );

    const result = await Effect.gen(function* () {
      const history = yield* PostHogReservationHistory;
      return yield* history.load(reservationId);
    }).pipe(Effect.provide(layer), Effect.runPromise);

    expect(result).toEqual({
      kind: "available",
      items: [
        {
          id: "posthog-event-uuid",
          event: { source: "reservation", kind: "payment_started" },
          title: "Payment started",
          description: "An online payment attempt began.",
          occurredAt: "2026-08-04T12:30:00Z",
          tone: "neutral",
        },
      ],
    });
    expect(capturedBody).toMatchObject({
      query: {
        kind: "HogQLQuery",
        values: {
          environment: "preview",
          reservationId: "reservation-id",
          serviceName: "deskohub-workspace",
        },
      },
      refresh: "blocking",
    });
    // A consenting author's events carry the account's distinct ID, so the
    // history finds every event of the reservation by its property alone.
    const { query } = Schema.decodeUnknownSync(
      Schema.Struct({ query: Schema.Struct({ query: Schema.String }) })
    )(capturedBody).query;
    expect(query).toContain(
      "WHERE properties.reservation_id = {reservationId}"
    );
    expect(query).not.toContain("distinct_id");
  });

  test("keeps offset timestamps and drops events with unreadable timestamps", async () => {
    const fetchHistory: typeof globalThis.fetch = Object.assign(
      async () =>
        Response.json({
          results: [
            [
              "payment started",
              "2026-08-04T14:30:00+02:00",
              "offset-uuid",
              null,
              null,
            ],
            [
              "payment started",
              "not a timestamp",
              "unreadable-uuid",
              null,
              null,
            ],
          ],
        }),
      { preconnect: originalFetch.preconnect }
    );
    const layer = PostHogReservationHistory.Default.pipe(
      Layer.provide(
        Layer.succeed(PostHogHistoryRuntimeConfig, {
          apiKey: "test-key",
          environment: "preview",
          host: "https://eu.posthog.test",
          projectId: PostHogProjectId.make("42"),
          serviceName: "deskohub-workspace",
        })
      ),
      Layer.provide(FetchHttpClient.layer)
    );

    const result = await Effect.gen(function* () {
      const history = yield* PostHogReservationHistory;
      return yield* history.load(reservationId);
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(FetchHttpClient.Fetch, fetchHistory),
      Effect.runPromise
    );

    expect(result).toMatchObject({
      kind: "available",
      items: [
        { id: "posthog-offset-uuid", occurredAt: "2026-08-04T12:30:00Z" },
      ],
    });
    expect(result.kind === "available" && result.items).toHaveLength(1);
  });

  test("orders events within one second by their exact time", () => {
    const event = (title: string, occurredAt: string) => ({
      id: title,
      event: { source: "reservation", kind: "payment_started" } as const,
      title,
      description: title,
      occurredAt,
      tone: "neutral" as const,
    });

    expect(
      mergeReservationHistory({
        durable: [event("second", "2026-08-04T12:25:03.109Z")],
        history: {
          kind: "available",
          items: [event("first", "2026-08-04T12:25:03.1Z")],
        },
      }).map(({ title }) => title)
    ).toEqual(["first", "second"]);
  });

  test("deduplicates durable milestones while preserving additional observations", () => {
    const durable = [
      {
        id: "durable-paid",
        event: { source: "reservation", kind: "payment_completed" } as const,
        title: "Payment received",
        description: "The reservation payment completed.",
        occurredAt: "2026-08-04T12:30:00Z",
        tone: "positive" as const,
      },
    ];
    expect(
      mergeReservationHistory({
        durable,
        history: {
          kind: "available",
          items: [
            {
              id: "observed-payment-started",
              event: { source: "reservation", kind: "payment_started" },
              title: "Payment started",
              description: "An online payment attempt began.",
              occurredAt: "2026-08-04T12:25:00Z",
              tone: "neutral",
            },
            {
              id: "observed-paid",
              event: { source: "reservation", kind: "payment_completed" },
              title: "Payment received",
              description: "A completed payment was observed.",
              occurredAt: "2026-08-04T12:30:01Z",
              tone: "positive",
            },
          ],
        },
      }).map(({ title }) => title)
    ).toEqual(["Payment started", "Payment received"]);
  });
});
