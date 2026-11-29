import {
  CacheInvalidationRequest,
  type WorkspaceCacheTag,
} from "@deskohub/workspace-rpc/cache-tags";
import { Data, Effect, Option, Schema } from "effect";
import { env } from "@/env";
import { QueuePublisher } from "./queue-publisher";

export const cacheInvalidationTopic = "workspace-cache-invalidation";

class CacheInvalidationEnqueueRejected extends Data.TaggedError(
  "CacheInvalidationEnqueueRejected"
)<{ readonly reason: "invalid-batch" | "cloud-tasks-required" }> {}

const decodeRequest = Schema.decodeUnknownOption(CacheInvalidationRequest);

export const enqueueFrontendInvalidation = Effect.fn(
  "cache.enqueueFrontendInvalidation"
)(function* (tags: readonly WorkspaceCacheTag[], generation: string) {
  if (tags.length === 0) {
    return;
  }
  if (env.WORKSPACE_RUNTIME_HOST !== "container") {
    return yield* new CacheInvalidationEnqueueRejected({
      reason: "cloud-tasks-required",
    });
  }
  const body = decodeRequest({ tags: [...new Set(tags)] });
  if (Option.isNone(body)) {
    return yield* new CacheInvalidationEnqueueRejected({
      reason: "invalid-batch",
    });
  }

  const publisher = yield* QueuePublisher;
  yield* publisher.publish({
    topic: cacheInvalidationTopic,
    message: body.value,
    options: { idempotencyKey: generation },
  });
});
