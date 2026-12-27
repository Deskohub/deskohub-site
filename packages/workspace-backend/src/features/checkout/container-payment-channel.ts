import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Data, Duration, Effect, Layer } from "effect";
import { retryingQueuePublisher } from "../../shared/backend/queue/collected-queue-publisher";
import { ConfiguredCloudTasksPublisher } from "../../shared/backend/queue/configured-cloud-tasks-publisher";
import { QueuePublisher } from "../../shared/backend/queue/queue-publisher";
import { runReservationFulfillment } from "../../workers/reservation-fulfillment-live";
import { CheckoutAnalyticsOverDatabase } from "./backend/analytics/checkout-analytics-live";
import type { ReservationFulfillmentRun } from "./checkout-payment-runtime";

/**
 * How long a request waits on fulfillment it runs itself. It stays well
 * inside the pay submit's deadline; a run cut short leaves its claim for the
 * paid-fulfillment queue or the next status refresh to take over.
 */
const requestFulfillmentBudget = Duration.seconds(25);

/**
 * How long a request tries to queue one message. One Cloud Tasks request may
 * take this long, so retries never delay the in-process fulfillment further.
 */
const requestPublishBudget = Duration.seconds(10);

export class RequestFulfillmentError extends Data.TaggedError(
  "RequestFulfillmentError"
)<{
  readonly orderId: WorkspaceReservationId;
  readonly cause: unknown;
}> {}

/**
 * Runs a paid fulfillment inside the request, bounded by
 * `requestFulfillmentBudget`. A timeout or a defect, such as fulfillment
 * config that cannot load, fails the run instead of the request.
 */
export const boundRequestFulfillment =
  (
    run: ReservationFulfillmentRun,
    budget: Duration.Input = requestFulfillmentBudget
  ): ReservationFulfillmentRun =>
  (orderId) =>
    run(orderId).pipe(
      Effect.timeout(budget),
      Effect.catchDefect((cause) => Effect.fail(cause)),
      Effect.mapError(
        (cause) => new RequestFulfillmentError({ orderId, cause })
      )
    );

/**
 * The API uses Nexi unless a verified preview supplies mock payments. Queue
 * messages go to Cloud Tasks with the retries the website's get, and
 * analytics to PostHog. Reservations fulfill in this process, so a zero-total
 * payment fulfills synchronously and a rejected paid-fulfillment enqueue
 * falls back to a run that does not depend on Cloud Tasks.
 */
export const containerPaymentChannel = {
  provider: "host" as const,
  publisher: Layer.unwrap(
    Effect.map(QueuePublisher, (publisher) =>
      retryingQueuePublisher(publisher, { within: requestPublishBudget })
    )
  ).pipe(Layer.provide(ConfiguredCloudTasksPublisher)),
  analytics: CheckoutAnalyticsOverDatabase,
  fulfillReservation: boundRequestFulfillment(runReservationFulfillment),
};
