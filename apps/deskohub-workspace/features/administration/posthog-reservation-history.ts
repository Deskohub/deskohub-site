import {
  PostHogReservationHistory as History,
  PostHogHistoryRuntimeConfig,
} from "@deskohub/workspace-backend/features/administration/posthog-reservation-history";
import { Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { env } from "@/env";
import { postHogRuntimeConfig } from "@/shared/backend/config/posthog.config";

export class PostHogReservationHistory extends History {
  static Live = this.Default.pipe(
    Layer.provide(
      Layer.succeed(PostHogHistoryRuntimeConfig, {
        apiKey: env.POSTHOG_API_KEY,
        // The deployment and service the server events are sent under.
        environment: postHogRuntimeConfig.environment,
        host: env.POSTHOG_API_HOST,
        projectId: env.POSTHOG_PROJECT_ID,
        serviceName: postHogRuntimeConfig.serviceName,
      })
    ),
    Layer.provide(FetchHttpClient.layer)
  );
}
