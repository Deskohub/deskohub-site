import { paidFulfillmentRedelivery } from "@deskohub/workspace-backend/features/checkout/backend/fulfillment/paid-fulfillment-queue-consumer";
import { paidFulfillmentTopic } from "@deskohub/workspace-backend/features/checkout/backend/fulfillment/paid-fulfillment-queue-publication";
import { WorkerCacheInvalidation } from "@deskohub/workspace-backend/workers/cache-invalidation";
import {
  consumePaidFulfillmentMessage,
  runStalledPaidFulfillmentReconciliation,
} from "@deskohub/workspace-backend/workers/paid-fulfillment-triggers";
import { Effect } from "effect";
import {
  defineSweep,
  schedulerCronRoute,
  tasksQueueRoute,
} from "./worker-routes";

const paidFulfillmentBatchLimit = 25;

/**
 * The fallback for paid orders whose fulfillment task was never sent or ran
 * out of retries, invoked by the `workspace-paid-fulfillment` Cloud Scheduler
 * job. Fulfillment's layer, and with it every provider config, is built per
 * run.
 */
export const paidFulfillmentReconciliationSweep = (
  run: ReturnType<
    typeof runStalledPaidFulfillmentReconciliation
  > = runStalledPaidFulfillmentReconciliation()
) =>
  defineSweep({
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
 * order the task names, building fulfillment's layer per delivery.
 */
export const paidFulfillmentQueueRoute = (
  preview: boolean,
  process: ReturnType<
    typeof consumePaidFulfillmentMessage
  > = consumePaidFulfillmentMessage()
) =>
  tasksQueueRoute({
    path: "/api/queues/workspace/paid-fulfillment",
    topic: paidFulfillmentTopic.topic,
    consume: paidFulfillmentTopic.consume(
      (message) =>
        process(message).pipe(Effect.provide(WorkerCacheInvalidation)),
      paidFulfillmentRedelivery
    ),
    preview,
  });

export const paidFulfillmentReconciliationRoute = (
  ...args: Parameters<typeof paidFulfillmentReconciliationSweep>
) => schedulerCronRoute(paidFulfillmentReconciliationSweep(...args));
