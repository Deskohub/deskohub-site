import "server-only";

import { cacheInvalidationTopic } from "@deskohub/workspace-backend/shared/frontend-invalidation-queue";
import { CacheInvalidationRequest } from "@deskohub/workspace-rpc/cache-tags";
import { Effect, Layer, Schema } from "effect";
import { revalidatePath, revalidateTag } from "next/cache";
import { after } from "next/server";
import { QueueMessageSendError, QueuePublisher } from "./queue-publisher";
import { VercelQueuePublisher } from "./vercel-queue-publisher";

const decodeInvalidation = Schema.decodeUnknownEffect(CacheInvalidationRequest);

/**
 * The website's queue for backend handlers it serves itself. Cache
 * invalidations need no queue here, because this process owns the cache: they
 * apply after the response, since Next refuses them while a page renders.
 */
export const InProcessQueuePublisher = Layer.effect(
  QueuePublisher,
  Effect.map(QueuePublisher, (queue) => ({
    publish: (publication) =>
      publication.topic === cacheInvalidationTopic
        ? decodeInvalidation(publication.message).pipe(
            Effect.flatMap(({ tags = [], paths = [] }) =>
              Effect.try(() =>
                after(() => {
                  for (const tag of tags) revalidateTag(tag, { expire: 0 });
                  for (const path of paths) revalidatePath(path);
                })
              )
            ),
            Effect.mapError(
              (cause) =>
                new QueueMessageSendError({ topic: publication.topic, cause })
            ),
            Effect.as("published" as const)
          )
        : queue.publish(publication),
  }))
).pipe(Layer.provide(VercelQueuePublisher));
