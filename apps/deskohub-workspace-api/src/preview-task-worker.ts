import type { QueueConsumer } from "@deskohub/workspace-backend/shared/backend/queue/queue-consumer";
import { workspaceQueueTopics } from "@deskohub/workspace-backend/shared/backend/queue/workspace-queue-topics";
import {
  type PreviewCacheCallbackInput,
  previewCacheCallbackTarget,
} from "@deskohub/workspace-cloud-run/preview-cache-callback";
import { previewQueueTopics } from "@deskohub/workspace-cloud-run/preview-environment";
import { previewCacheHeaders } from "@deskohub/workspace-cloud-run/preview-probe-response";
import { Effect, Layer } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import {
  type PreviewCacheTaskTransport,
  previewCacheTask,
  snapshotPreviewWorker,
} from "./preview-cache-task";
import { previewHealthRoutes } from "./preview-environment-routes";
import {
  type PreviewQueueTaskTopic,
  previewQueueTask,
} from "./preview-queue-task";

type Consumers = Readonly<Record<PreviewQueueTaskTopic, QueueConsumer<never>>>;
const cache = "workspace-cache-invalidation";
const ordinary = previewQueueTopics.filter((topic) => topic !== cache);
const unavailable = HttpServerResponse.empty({
  status: 503,
  headers: previewCacheHeaders,
});

const bindWorker = (
  input: PreviewCacheCallbackInput,
  transport: PreviewCacheTaskTransport,
  consumers: Consumers
) => {
  try {
    const taken = snapshotPreviewWorker(input, transport);
    if (
      !taken ||
      !previewCacheCallbackTarget(taken.input) ||
      Reflect.ownKeys(consumers).length !== ordinary.length
    )
      return undefined;
    const handlers = new Map<
      string,
      (request: Request) => Effect.Effect<Response>
    >();
    for (const topic of ordinary) {
      const consumer = Object.getOwnPropertyDescriptor(consumers, topic);
      if (!consumer?.enumerable || typeof consumer.value !== "function")
        return undefined;
      handlers.set(
        topic,
        previewQueueTask(
          taken.input,
          topic,
          consumer.value,
          taken.transport.keys
        )
      );
    }
    handlers.set(cache, previewCacheTask(taken.input, taken.transport));
    return handlers;
  } catch {
    return undefined;
  }
};

/**
 * Offline worker with an injected consumer for every ordinary preview queue.
 * A missing consumer or invalid callback binding keeps the entire worker
 * unavailable. No default queues, cron routes or production handlers exist here.
 */
export const previewTaskWorker = (
  input: PreviewCacheCallbackInput,
  transport: PreviewCacheTaskTransport,
  consumers: Consumers
) => {
  const handlers = bindWorker(input, transport, consumers);
  return Layer.mergeAll(
    previewHealthRoutes(handlers !== undefined),
    ...previewQueueTopics.map((topic) => {
      const handle = handlers?.get(topic);
      return HttpRouter.add(
        "POST",
        workspaceQueueTopics[topic],
        handle
          ? Effect.gen(function* () {
              const request = yield* HttpServerRequest.HttpServerRequest;
              const web = yield* HttpServerRequest.toWeb(request);
              return HttpServerResponse.fromWeb(yield* handle(web));
            }).pipe(Effect.orElseSucceed(() => unavailable))
          : unavailable
      );
    })
  );
};
