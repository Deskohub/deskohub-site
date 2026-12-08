import {
  CloudinaryWebhookVerifier,
  makeCloudinaryRuntimeConfigLayer,
  verifyCloudinaryWebhookRequest,
} from "@deskohub/cloudinary/webhook";
import { cloudinaryWebhookRefusal } from "@deskohub/workspace-backend/features/gallery/cloudinary-webhook-disposition";
import { ConfiguredCloudTasksPublisher } from "@deskohub/workspace-backend/shared/backend/queue/configured-cloud-tasks-publisher";
import type { QueuePublisher } from "@deskohub/workspace-backend/shared/backend/queue/queue-publisher";
import { WebhookRefusal } from "@deskohub/workspace-backend/shared/backend/webhook-disposition";
import { enqueueCacheInvalidation } from "@deskohub/workspace-backend/shared/frontend-invalidation-queue";
import {
  workspaceCacheTag,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc/cache-tags";
import { Config, ConfigProvider, Effect, Layer, Redacted } from "effect";
import { webhookRoute } from "./webhook-route";

/**
 * The verifier for the Workspace media account, read from configuration on
 * each delivery, so the service starts without Cloudinary settings.
 */
const CloudinaryWebhookVerifierFromConfig = Layer.unwrap(
  Config.all({
    cloudName: Config.String("NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME"),
    apiKey: Config.Redacted("CLOUDINARY_API_KEY"),
    apiSecret: Config.Redacted("CLOUDINARY_API_SECRET"),
  }).pipe(
    Effect.map(({ cloudName, apiKey, apiSecret }) =>
      CloudinaryWebhookVerifier.Default.pipe(
        Layer.provide(
          makeCloudinaryRuntimeConfigLayer({
            cloudName,
            apiKey: Redacted.value(apiKey),
            apiSecret: Redacted.value(apiSecret),
            serviceName: "deskohub-workspace",
          })
        )
      )
    )
  )
);

const galleryTag = workspaceCacheTag(workspaceCacheTags.cloudinary);

/**
 * A verified delivery queues the expiry of every gallery cache entry for the
 * website. A delivery whose task could not be queued answers 500, which
 * Cloudinary treats as failed and may send again. The payload never reaches
 * the logs.
 */
const receiveCloudinaryWebhook = Effect.fn("receiveCloudinaryWebhook")(
  function* (request: Request) {
    yield* verifyCloudinaryWebhookRequest(request).pipe(
      Effect.mapError(cloudinaryWebhookRefusal)
    );
    yield* enqueueCacheInvalidation(
      { tags: [galleryTag] },
      crypto.randomUUID()
    ).pipe(
      Effect.mapError(
        (cause) =>
          new WebhookRefusal({
            disposition: { kind: "retry", severity: "error" },
            code: "cache_invalidation_enqueue_failed",
            codeVisibility: "logs-only",
            cause,
          })
      )
    );
    yield* Effect.logInfo("Cloudinary webhook queued gallery cache expiry");
    return {};
  }
);

/**
 * POST /webhooks/cloudinary over the given verifier and queue publisher.
 * Their configuration is read on each delivery from the service's
 * configuration, so a missing setting fails the delivery with a 500 rather
 * than the service's start.
 */
export const cloudinaryWebhookRoute = <E>(
  services: Layer.Layer<CloudinaryWebhookVerifier | QueuePublisher, E>
) =>
  Layer.unwrap(
    Effect.map(ConfigProvider.ConfigProvider, (configProvider) =>
      webhookRoute({
        path: "/webhooks/cloudinary",
        operation: "cloudinaryWebhook",
        failureMessage: "Cloudinary webhook processing failed",
        handle: (request) =>
          receiveCloudinaryWebhook(request).pipe(
            Effect.provide(services),
            Effect.provideService(ConfigProvider.ConfigProvider, configProvider)
          ),
      })
    )
  );

/** Cloudinary media notifications, which expire the website's gallery. */
export const cloudinaryWebhookRoutes = () =>
  cloudinaryWebhookRoute(
    Layer.mergeAll(
      CloudinaryWebhookVerifierFromConfig,
      ConfiguredCloudTasksPublisher
    )
  );
