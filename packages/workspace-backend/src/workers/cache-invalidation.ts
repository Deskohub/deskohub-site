import { Layer } from "effect";
import { ConfiguredCloudTasksPublisher } from "../shared/backend/queue/configured-cloud-tasks-publisher";
import { QueuedCacheInvalidation } from "../shared/frontend-invalidation-queue";

/**
 * Cache invalidation for worker runs: each Dotypos reservation write queues
 * the website's cache refresh as a Cloud Task, since a worker has no Next.js
 * cache of its own to expire. Provide it around a run that writes
 * reservations.
 */
export const WorkerCacheInvalidation = QueuedCacheInvalidation.pipe(
  Layer.provide(ConfiguredCloudTasksPublisher)
);
