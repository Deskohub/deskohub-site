import { paidFulfillmentTopic } from "@deskohub/workspace-backend/features/checkout/backend/fulfillment/paid-fulfillment-queue-publication";
import { WorkerCacheInvalidation } from "@deskohub/workspace-backend/workers/cache-invalidation";
import {
  consumeWorkerPaidFulfillmentMessage,
  runStalledPaidFulfillmentReconciliation,
} from "@deskohub/workspace-backend/workers/paid-fulfillment-triggers";
import { Effect } from "effect";
import {
  type PaidFulfillmentMessageProcessor,
  paidFulfillmentConsumer,
} from "./task-consumers";
import { schedulerCronRoute, tasksQueueRoute } from "./worker-routes";

const paidFulfillmentBatchLimit = 25;

/**
 * The fallback for paid orders whose fulfillment task was never sent or ran
 * out of retries, invoked by the `workspace-paid-fulfillment` Cloud Scheduler
 * job. Fulfillment's layer, and with it every provider config, is built per
 * run.
 */
export const paidFulfillmentReconciliationRoute = (
  run: ReturnType<
    typeof runStalledPaidFulfillmentReconciliation
  > = runStalledPaidFulfillmentReconciliation()
) =>
  schedulerCronRoute({
    path: "/api/cron/workspace/paid-fulfillment",
    failureMessage: "Paid fulfillment reconciliation failed",
    input: () => ({
      now: Temporal.Now.instant(),
      limit: paidFulfillmentBatchLimit,
    }),
    run: (input) => run(input).pipe(Effect.provide(WorkerCacheInvalidation)),
  });

/**
 * The tasks worker's paid-fulfillment queue handler: it fulfills the paid
 * reservation, delivers the paid pass or settles the recorded withdrawal the
 * task names, building that work's layer per delivery.
 */
export const paidFulfillmentQueueRoute = (
  preview: boolean,
  process: PaidFulfillmentMessageProcessor = consumeWorkerPaidFulfillmentMessage
) =>
  tasksQueueRoute({
    path: "/api/queues/workspace/paid-fulfillment",
    topic: paidFulfillmentTopic.topic,
    consume: paidFulfillmentConsumer(process, WorkerCacheInvalidation),
    preview,
  });
