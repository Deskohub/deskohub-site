import { afterEach, describe, expect, test } from "bun:test";
import { PostHogProjectId } from "@deskohub/analytics-posthog/identifiers";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Effect, Layer, Result, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { makeRecordingWorkspaceDatabase } from "../../db/recording-database.test-utils";
import { dotyposEnvironment } from "../../shared/backend/config/dotypos.config.test-utils";
import { previewTaskPublication } from "../../shared/backend/queue/preview-task-publication";
import { previewExternalProviders } from "../../shared/preview-external-providers";
import { makePreviewHarness } from "../../shared/preview-external-providers.test-utils";
import {
  allPreviewMarkerCases,
  forgedProviders,
  forgedPublication,
  untypedPublication,
  validTaskPublicationFor,
} from "../../shared/preview-host-markers.test-utils";
import {
  bindingFor,
  observingConfig,
  runtimeFor,
  runtimeSettingsFor,
  type Settings,
  withAmbientEnv,
} from "../../shared/preview-runtime.test-utils";
import { AdministrationReservationReads } from "./administration-reservation-reads.service";
import { PaymentAdministrationService } from "./payment-administration.service";
import {
  historyReservationRow,
  makeRecordingTransport,
  usablePostHogSettings,
  withForbiddenGlobalFetch,
} from "./posthog-history.test-utils";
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

const usablePostHogConfig = {
  apiKey: "synthetic-posthog-key",
  environment: "production",
  host: "https://eu.posthog.test",
  projectId: PostHogProjectId.make("42"),
  serviceName: "deskohub-workspace",
};

const makeSyntheticDatabase = () =>
  makeRecordingWorkspaceDatabase((text) => {
    if (
      text.includes('"workspace_reservations"') &&
      text.includes('"checkout_session_key"')
    ) {
      return [historyReservationRow(reservationId)];
    }
    return [];
  });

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

  test("returns unavailable without fetching on every installed preview marker at build or call time while preserving ordinary fetches", async () => {
    const runtime = runtimeFor(1878, "api");
    const transport = makeRecordingTransport();
    const baseLayer = PostHogReservationHistory.Default.pipe(
      Layer.provide(
        Layer.merge(
          Layer.succeed(PostHogHistoryRuntimeConfig, usablePostHogConfig),
          FetchHttpClient.layer
        )
      ),
      Layer.provide(transport.layer)
    );

    await withForbiddenGlobalFetch(async () => {
      // Warm an ordinary service first in the same process.
      const ordinaryService = await Effect.service(
        PostHogReservationHistory
      ).pipe(Effect.provide(baseLayer), Effect.runPromise);
      const ordinaryBefore = await Effect.runPromise(
        ordinaryService.load(reservationId)
      );
      expect(ordinaryBefore.kind).toBe("available");
      expect(transport.postHogRequests).toHaveLength(1);

      for (const marker of allPreviewMarkerCases(runtime)) {
        const beforeCount = transport.postHogRequests.length;
        const builtUnderPreview = await Effect.flatMap(
          PostHogReservationHistory,
          (history) => history.load(reservationId)
        ).pipe(
          Effect.provide(baseLayer.pipe(Layer.provide(marker.layer))),
          Effect.runPromise
        );
        expect(builtUnderPreview, `${marker.name} (build-time)`).toEqual({
          kind: "unavailable",
        });

        const calledUnderPreview = await ordinaryService
          .load(reservationId)
          .pipe(Effect.provide(marker.layer), Effect.runPromise);
        expect(calledUnderPreview, `${marker.name} (call-time)`).toEqual({
          kind: "unavailable",
        });

        expect(transport.postHogRequests.length, marker.name).toBe(beforeCount);
      }

      // Ordinary host still fetches afterwards.
      const ordinaryAfter = await Effect.runPromise(
        ordinaryService.load(reservationId)
      );
      expect(ordinaryAfter.kind).toBe("available");
      expect(transport.postHogRequests).toHaveLength(2);
    });
  });

  test("AdministrationReservationReads defaults enforce unavailable history and zero PostHog credential reads on installed previews", async () => {
    const runtime = runtimeFor(1878, "api");
    const transport = makeRecordingTransport();
    const ambientSettings: Settings = {
      ...dotyposEnvironment,
      ...usablePostHogSettings,
      NEXI_API_ORIGIN: "https://nexi.invalid",
      NEXI_API_KEY: "synthetic-nexi-key",
    };

    await withForbiddenGlobalFetch(async () => {
      await withAmbientEnv(ambientSettings, async () => {
        // Warm ordinary AdministrationReservationReads first in the same process.
        const ordinaryDb = await makeSyntheticDatabase();
        const ordinaryConfig = observingConfig(ambientSettings);
        const ordinaryDetail = await Effect.flatMap(
          AdministrationReservationReads,
          (reads) => reads.loadReservation(reservationId)
        ).pipe(
          Effect.provide(
            AdministrationReservationReads.overDatabase(
              PaymentAdministrationService.LocalOnly
            ).pipe(
              Layer.provide(
                Layer.mergeAll(
                  ordinaryDb.layer,
                  ordinaryConfig.layer,
                  transport.layer
                )
              )
            )
          ),
          Effect.runPromise
        );
        expect(ordinaryDetail?.timeline.map((item) => item.title)).toContain(
          "Payment started"
        );
        expect(transport.postHogRequests).toHaveLength(1);
        expect(transport.postHogRequests[0]?.authorization).toBe(
          "Bearer synthetic-posthog-key"
        );
        expect(
          [...ordinaryConfig.observedConfigKeys].filter((key) =>
            key.includes("POSTHOG")
          )
        ).not.toEqual([]);

        const requestsAfterOrdinary = transport.requests.length;

        // Installed preview with usable providers (both PreviewExternalProviders alone and full with PreviewTaskPublication)
        // on LiveOverDatabase and StandaloneOverDatabase never reads PostHog credentials or calls PostHog.
        const previewDotypos = makePreviewHarness("reads-default").dotypos;
        const apiProviders = previewExternalProviders({
          binding: bindingFor(runtime),
          role: "api",
          dotypos: previewDotypos,
          checkoutPayment: "mock",
        });
        const fullPreview = Layer.merge(
          apiProviders,
          validTaskPublicationFor(runtime, "api")
        );

        for (const [label, marker] of [
          ["PreviewExternalProviders alone", apiProviders],
          ["full installed preview", fullPreview],
        ] as const) {
          for (const [variant, readsLayer] of [
            [
              "LiveOverDatabase",
              AdministrationReservationReads.LiveOverDatabase,
            ],
            [
              "StandaloneOverDatabase",
              AdministrationReservationReads.StandaloneOverDatabase,
            ],
          ] as const) {
            const db = await makeSyntheticDatabase();
            const observed = observingConfig({
              ...ambientSettings,
              ...runtimeSettingsFor(runtime),
            });
            const detail = await Effect.flatMap(
              AdministrationReservationReads,
              (reads) => reads.loadReservation(reservationId)
            ).pipe(
              Effect.provide(
                readsLayer.pipe(
                  Layer.provide(
                    Layer.mergeAll(
                      db.layer,
                      observed.layer,
                      marker,
                      transport.layer
                    )
                  )
                )
              ),
              Effect.runPromise
            );
            expect(detail, `${label} / ${variant}`).not.toBeNull();
            expect(
              detail?.timeline.map((item) => item.title),
              `${label} / ${variant}`
            ).not.toContain("Payment started");
            expect(
              [...observed.observedConfigKeys].filter((key) =>
                key.includes("POSTHOG")
              ),
              `${label} / ${variant} PostHog config keys`
            ).toEqual([]);
            expect(transport.requests.length, `${label} / ${variant}`).toBe(
              requestsAfterOrdinary
            );
          }
        }

        // Partial/malformed or PreviewTaskPublication-only hosts fail closed without
        // reading PostHog credentials or touching the transport even during parallel build.
        const worker = runtimeFor(1878, "tasks-worker");
        for (const marker of [
          validTaskPublicationFor(runtime, "api"),
          validTaskPublicationFor(worker, "tasks-worker"),
          previewTaskPublication(undefined),
          untypedPublication({ binding: bindingFor(runtime), role: "api" }),
          forgedPublication({}),
          forgedPublication(undefined),
          previewExternalProviders({
            binding: bindingFor(runtime),
            role: "api",
          }),
          previewExternalProviders(undefined),
          forgedProviders(undefined),
        ]) {
          const db = await makeSyntheticDatabase();
          const observed = observingConfig({
            ...ambientSettings,
            ...runtimeSettingsFor(runtime),
          });
          const result = await Effect.flatMap(
            AdministrationReservationReads,
            (reads) => reads.loadReservation(reservationId)
          ).pipe(
            Effect.provide(
              AdministrationReservationReads.StandaloneOverDatabase.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    db.layer,
                    observed.layer,
                    marker,
                    transport.layer
                  )
                )
              )
            ),
            Effect.result,
            Effect.runPromise
          );
          expect(Result.isFailure(result)).toBe(true);
          expect(
            [...observed.observedConfigKeys].filter((key) =>
              key.includes("POSTHOG")
            )
          ).toEqual([]);
          expect(transport.requests.length).toBe(requestsAfterOrdinary);
        }

        // Misconfigured production stage and ambient-only installed previews also
        // fail closed without reading PostHog credentials or touching the transport.
        const misconfiguredDb = await makeSyntheticDatabase();
        const misconfiguredConfig = observingConfig({
          ...runtimeSettingsFor(runtime),
          ...ambientSettings,
        });
        const misconfiguredResult = await Effect.flatMap(
          AdministrationReservationReads,
          (reads) => reads.loadReservation(reservationId)
        ).pipe(
          Effect.provide(
            AdministrationReservationReads.StandaloneOverDatabase.pipe(
              Layer.provide(
                Layer.mergeAll(
                  misconfiguredDb.layer,
                  misconfiguredConfig.layer,
                  fullPreview,
                  transport.layer
                )
              )
            )
          ),
          Effect.result,
          Effect.runPromise
        );
        expect(Result.isFailure(misconfiguredResult)).toBe(true);
        expect(
          [...misconfiguredConfig.observedConfigKeys].filter((key) =>
            key.includes("POSTHOG")
          )
        ).toEqual([]);
        expect(transport.requests.length).toBe(requestsAfterOrdinary);

        const ambientOnlyDb = await makeSyntheticDatabase();
        const ambientOnlyResult = await Effect.flatMap(
          AdministrationReservationReads,
          (reads) => reads.loadReservation(reservationId)
        ).pipe(
          Effect.provide(
            AdministrationReservationReads.StandaloneOverDatabase.pipe(
              Layer.provide(
                Layer.mergeAll(
                  ambientOnlyDb.layer,
                  fullPreview,
                  transport.layer
                )
              )
            )
          ),
          Effect.result,
          Effect.runPromise
        );
        expect(Result.isFailure(ambientOnlyResult)).toBe(true);
        expect(transport.requests.length).toBe(requestsAfterOrdinary);

        // Ordinary host without PostHog credentials succeeds with durable timeline and zero PostHog requests.
        const unconfiguredDb = await makeSyntheticDatabase();
        const unconfiguredDetail = await Effect.flatMap(
          AdministrationReservationReads,
          (reads) => reads.loadReservation(reservationId)
        ).pipe(
          Effect.provide(
            AdministrationReservationReads.overDatabase(
              PaymentAdministrationService.LocalOnly
            ).pipe(
              Layer.provide(
                Layer.mergeAll(
                  unconfiguredDb.layer,
                  observingConfig(dotyposEnvironment).layer,
                  transport.layer
                )
              )
            )
          ),
          Effect.runPromise
        );
        expect(unconfiguredDetail).not.toBeNull();
        expect(
          unconfiguredDetail?.timeline.map((item) => item.title)
        ).not.toContain("Payment started");
        expect(transport.postHogRequests).toHaveLength(1);
      });
    });
  });
});
