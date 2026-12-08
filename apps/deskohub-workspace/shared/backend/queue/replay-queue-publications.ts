import { publishQueuePublications } from "@deskohub/workspace-backend/shared/backend/queue/collected-queue-publisher";
import { Effect } from "effect";
import type { QueuePublication } from "./queue-publisher";
import { VercelQueuePublisher } from "./vercel-queue-publisher";

/**
 * Publishes to Vercel Queues the queue messages a backend call returned
 * instead of sending. The Workspace backend now publishes its own messages
 * to Cloud Tasks and returns none; this covers a backend revision that still
 * returns them until the Vercel Queues are retired.
 */
export const replayQueuePublications = (
  publications: readonly QueuePublication[]
) =>
  publishQueuePublications(publications).pipe(
    Effect.provide(VercelQueuePublisher)
  );
