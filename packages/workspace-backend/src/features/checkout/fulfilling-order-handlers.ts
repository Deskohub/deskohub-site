import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Data, Duration, Effect } from "effect";
import { ConfiguredCloudTasksPublisher } from "../../shared/backend/queue/configured-cloud-tasks-publisher";
import { runReservationFulfillment } from "../../workers/reservation-fulfillment-live";
import type { HandlersByKind } from "./backend/payment/order-payment-handlers.service";
import {
  orderHandlers,
  type ReservationFulfillmentRun,
} from "./checkout-payment-runtime";

/**
 * How long a request waits on fulfillment it runs itself. It stays well
 * inside the pay submit's deadline; a run cut short leaves its claim for the
 * paid-fulfillment queue or the next status refresh to take over.
 */
const requestFulfillmentBudget = Duration.seconds(25);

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
 * The order payment handlers of a Cloud Run service that publishes its queue
 * messages to Cloud Tasks itself. Reservations fulfill in this process, as
 * the website's handlers do, so a zero-total payment fulfills synchronously
 * and a rejected paid-fulfillment enqueue falls back to a run that does not
 * depend on Cloud Tasks.
 */
export const fulfillingOrderHandlers = <E = never, R = never>(
  passPurchase?: Effect.Effect<
    NonNullable<HandlersByKind["pass-purchase"]>,
    E,
    R
  >
) =>
  orderHandlers(ConfiguredCloudTasksPublisher, {
    passPurchase,
    fulfillReservation: boundRequestFulfillment(runReservationFulfillment),
  });
