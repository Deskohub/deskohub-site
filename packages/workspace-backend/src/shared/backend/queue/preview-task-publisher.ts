import type { PreviewEnvironmentProofInput } from "@deskohub/workspace-cloud-run/preview-environment-proof";
import { previewTaskRouting } from "@deskohub/workspace-cloud-run/preview-task-destination";
import { Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { GoogleAccessToken } from "../google-cloud/google-access-token";
import { CloudTasksQueuePublisher } from "./cloud-tasks-queue-publisher";
import { QueueMessageSendError, QueuePublisher } from "./queue-publisher";

/** Offline per-PR publisher. The caller supplies both transport and token service.
 * Freeze routing at layer build, without retaining the database URL in the publisher.
 */
export const PreviewTaskPublisher = (
  input: PreviewEnvironmentProofInput,
  transport: typeof globalThis.fetch
) =>
  Layer.effect(
    QueuePublisher,
    Effect.gen(function* () {
      const access = yield* GoogleAccessToken;
      const destinationFor = previewTaskRouting(input);
      return QueuePublisher.of({
        publish: ({ topic, message, options }) => {
          const destination = destinationFor?.(topic);
          if (!destination)
            return Effect.fail(new QueueMessageSendError({ topic }));
          const { queueId, ...settings } = destination;
          return Effect.flatMap(QueuePublisher, (publisher) =>
            publisher.publish({ topic, message, options })
          ).pipe(
            Effect.provide(
              CloudTasksQueuePublisher({
                ...settings,
                queueIds: { [topic]: queueId },
              })
            ),
            Effect.provideService(GoogleAccessToken, access),
            Effect.provideService(FetchHttpClient.Fetch, transport)
          );
        },
      });
    })
  );
