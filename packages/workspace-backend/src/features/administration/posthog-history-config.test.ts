import { describe, expect, test } from "bun:test";
import { PostHogProjectId } from "@deskohub/analytics-posthog/identifiers";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { ConfigProvider, Effect, Layer, Result } from "effect";
import { previewExternalProviders } from "../../shared/preview-external-providers";
import { allPreviewMarkerCases } from "../../shared/preview-host-markers.test-utils";
import {
  observingConfig,
  runtimeFor,
  runtimeSettingsFor,
  type Settings,
  withAmbientEnv,
} from "../../shared/preview-runtime.test-utils";
import {
  makeRecordingTransport,
  usablePostHogSettings,
  withForbiddenGlobalFetch,
} from "./posthog-history.test-utils";
import {
  postHogHistoryConfig,
  postHogReservationHistory,
} from "./posthog-history-config";
import {
  PostHogHistoryRuntimeConfig,
  PostHogReservationHistory,
} from "./posthog-reservation-history";

const reservationId = workspaceReservationIdSchema.make("reservation-config");

describe("shared PostHog history configuration", () => {
  test("blocks PostHog reads and fetches across every installed preview marker even with usable ambient config and warmed ordinary service", async () => {
    const runtime = runtimeFor(1878, "api");
    const transport = makeRecordingTransport();

    await withForbiddenGlobalFetch(async () => {
      await withAmbientEnv(usablePostHogSettings, async () => {
        // Warm ordinary history first in the same process.
        const ordinaryBefore = await Effect.flatMap(
          PostHogReservationHistory,
          (history) => history.load(reservationId)
        ).pipe(
          Effect.provide(
            postHogReservationHistory.pipe(Layer.provide(transport.layer))
          ),
          Effect.runPromise
        );
        expect(ordinaryBefore.kind).toBe("available");
        expect(transport.requests).toHaveLength(1);
        expect(transport.requests[0]).toMatchObject({
          url: "https://eu.posthog.test/api/projects/42/query/",
          authorization: "Bearer synthetic-posthog-key",
        });

        for (const marker of allPreviewMarkerCases(runtime)) {
          const observed = observingConfig({
            ...usablePostHogSettings,
            ...runtimeSettingsFor(runtime),
          });
          const explicitConfig = await Effect.service(
            PostHogHistoryRuntimeConfig
          ).pipe(
            Effect.provide(
              postHogHistoryConfig.pipe(
                Layer.provide(Layer.merge(marker.layer, observed.layer))
              )
            ),
            Effect.runPromise
          );
          expect(explicitConfig.apiKey, marker.name).toBeUndefined();
          expect(explicitConfig.host, marker.name).toBeUndefined();
          expect(explicitConfig.projectId, marker.name).toBeUndefined();
          expect(
            [...observed.observedConfigKeys].filter((key) =>
              key.includes("POSTHOG")
            ),
            `${marker.name} config`
          ).toEqual([]);

          const explicitHistory = await Effect.flatMap(
            PostHogReservationHistory,
            (history) => history.load(reservationId)
          ).pipe(
            Effect.provide(
              postHogReservationHistory.pipe(
                Layer.provide(
                  Layer.mergeAll(marker.layer, observed.layer, transport.layer)
                )
              )
            ),
            Effect.runPromise
          );
          expect(explicitHistory, `${marker.name} explicit`).toEqual({
            kind: "unavailable",
          });
          expect(
            [...observed.observedConfigKeys].filter((key) =>
              key.includes("POSTHOG")
            ),
            `${marker.name} history`
          ).toEqual([]);

          // Ambient process.env usable without an explicit ConfigProvider layer.
          const ambientHistory = await Effect.flatMap(
            PostHogReservationHistory,
            (history) => history.load(reservationId)
          ).pipe(
            Effect.provide(
              postHogReservationHistory.pipe(
                Layer.provide(Layer.merge(marker.layer, transport.layer))
              )
            ),
            Effect.runPromise
          );
          expect(ambientHistory, `${marker.name} ambient`).toEqual({
            kind: "unavailable",
          });
        }

        expect(transport.requests).toHaveLength(1);

        // Ordinary host still fetches afterwards.
        const ordinaryAfter = await Effect.flatMap(
          PostHogReservationHistory,
          (history) => history.load(reservationId)
        ).pipe(
          Effect.provide(
            postHogReservationHistory.pipe(Layer.provide(transport.layer))
          ),
          Effect.runPromise
        );
        expect(ordinaryAfter.kind).toBe("available");
        expect(transport.requests).toHaveLength(2);
      });
    });
  });

  test("preserves ordinary stage precedence, trimming, partial omission, and ConfigError semantics", async () => {
    const transport = makeRecordingTransport();

    await withForbiddenGlobalFetch(async () => {
      const readConfig = (settings: Settings) =>
        Effect.service(PostHogHistoryRuntimeConfig).pipe(
          Effect.provide(
            postHogHistoryConfig.pipe(
              Layer.provide(observingConfig(settings).layer)
            )
          ),
          Effect.runPromise
        );

      expect(
        await readConfig({
          WORKSPACE_DEPLOYMENT_STAGE: " production ",
          VERCEL_ENV: "preview",
          POSTHOG_SERVICE_NAME: " custom-service ",
          POSTHOG_API_KEY: " key-1 ",
          POSTHOG_API_HOST: " https://eu.posthog.test/ ",
          POSTHOG_PROJECT_ID: " 42 ",
        })
      ).toEqual({
        environment: "production",
        serviceName: "custom-service",
        apiKey: "key-1",
        host: "https://eu.posthog.test/",
        projectId: PostHogProjectId.make("42"),
      });

      expect(
        await readConfig({
          WORKSPACE_DEPLOYMENT_STAGE: "   ",
          VERCEL_ENV: "preview",
          POSTHOG_SERVICE_NAME: "   ",
          POSTHOG_API_KEY: "key-only",
          POSTHOG_PROJECT_ID: "",
        })
      ).toEqual({
        environment: "preview",
        serviceName: "deskohub-workspace",
      });

      // Partial credentials read as unavailable without contacting PostHog.
      const partial = await Effect.flatMap(
        PostHogReservationHistory,
        (history) => history.load(reservationId)
      ).pipe(
        Effect.provide(
          postHogReservationHistory.pipe(
            Layer.provide(
              Layer.merge(
                observingConfig({
                  WORKSPACE_DEPLOYMENT_STAGE: "production",
                  POSTHOG_API_KEY: "key-only",
                  POSTHOG_API_HOST: "https://eu.posthog.test",
                }).layer,
                transport.layer
              )
            )
          )
        ),
        Effect.runPromise
      );
      expect(partial).toEqual({ kind: "unavailable" });
      expect(transport.requests).toHaveLength(0);

      // ConfigProvider SourceError stays a typed ConfigError on ordinary hosts,
      // while installed previews bypass the provider entirely.
      const brokenProvider = ConfigProvider.layer(
        ConfigProvider.make(() =>
          Effect.fail(
            new ConfigProvider.SourceError({
              message: "synthetic config outage",
            })
          )
        )
      );
      const ordinaryError = await Effect.service(
        PostHogHistoryRuntimeConfig
      ).pipe(
        Effect.provide(
          postHogHistoryConfig.pipe(Layer.provide(brokenProvider))
        ),
        Effect.result,
        Effect.runPromise
      );
      expect(ordinaryError).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "ConfigError" },
      });

      const previewBypass = await Effect.flatMap(
        PostHogReservationHistory,
        (history) => history.load(reservationId)
      ).pipe(
        Effect.provide(
          postHogReservationHistory.pipe(
            Layer.provide(
              Layer.mergeAll(
                previewExternalProviders(undefined),
                brokenProvider,
                transport.layer
              )
            )
          )
        ),
        Effect.result,
        Effect.runPromise
      );
      expect(previewBypass).toEqual(Result.succeed({ kind: "unavailable" }));
      expect(transport.requests).toHaveLength(0);
    });
  });
});
