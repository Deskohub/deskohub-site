import type { CheckoutAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import type { ReservationLifecycleEvent } from "@deskohub/workspace-domain/features/checkout/reservation-lifecycle-events";
import { moneyMajorAmount } from "@deskohub/workspace-domain/shared/money/money";
import { Cache, Duration, Effect, Exit, Layer, Option } from "effect";
import { WorkspaceDatabase } from "../../../../db/database.service";
import type { WorkspaceReservationRow } from "../../../../db/schema";
import {
  ServerAnalytics,
  type ServerEventProperties,
} from "../../../../shared/backend/analytics/server-analytics.service";
import { WorkspaceServerAnalyticsLayer } from "../../../../shared/backend/analytics/workspace-server-analytics";
import { catchRecoverableCause } from "../../../../shared/recoverable-cause";
import type { PaymentAttempt } from "../repositories/payment-attempt.repository";
import { CheckoutAnalytics } from "./checkout-analytics.service";
import { ReservationAnalyticsPerson } from "./reservation-analytics-person";

type CheckoutEventTimestamp = WorkspaceReservationRow["createdAt"];

type PaymentLifecycleAttempt = Pick<
  PaymentAttempt,
  "amount" | "id" | "provider" | "workspaceReservationId"
>;

type LifecycleReservation = Pick<WorkspaceReservationRow, "id">;
type ReservationEventInput = {
  readonly reservation: LifecycleReservation;
  readonly timestamp: CheckoutEventTimestamp;
};
type PaymentEventInput = {
  readonly attempt: PaymentLifecycleAttempt;
  readonly timestamp: CheckoutEventTimestamp;
};

/** Checkout analytics over the caller's `ServerAnalytics` and `ReservationAnalyticsPerson`. */
export const CheckoutAnalyticsDefault = Layer.effect(
  CheckoutAnalytics,
  Effect.gen(function* () {
    const analytics = yield* ServerAnalytics;
    const person = yield* ReservationAnalyticsPerson;

    // Read once per reservation for the run this layer is built for, so
    // a withdrawal applies from the next request on. A failed read isn't
    // kept, so the next event reads again.
    const linkedAccounts = yield* Cache.makeWith(person.linkedAccount, {
      capacity: Number.POSITIVE_INFINITY,
      timeToLive: (exit) =>
        Exit.isSuccess(exit) ? Duration.infinity : Duration.zero,
    });

    /**
     * The account the reservation's events join; none, so the event goes
     * out without a person, when its author's consent can't be read.
     * Payment, webhook, and fulfillment work captures on its way, so no
     * failure of the read, a defect included, fails it.
     */
    const linkedAccount = Effect.fn("CheckoutAnalytics.linkedAccount")(
      (
        reservationId: LifecycleReservation["id"],
        _event: ReservationLifecycleEvent
      ) => Cache.get(linkedAccounts, reservationId),
      (effect, _reservationId, event) =>
        effect.pipe(
          catchRecoverableCause((cause) =>
            Effect.as(
              Effect.logWarning(
                "Lifecycle event captured without a person: the author's analytics consent couldn't be read",
                { event, cause }
              ),
              Option.none()
            )
          )
        )
    );

    const captureLifecycleEvent = Effect.fnUntraced(function* (input: {
      readonly event: ReservationLifecycleEvent;
      readonly reservationId: LifecycleReservation["id"];
      readonly occurrenceId: string;
      readonly properties: ServerEventProperties;
      readonly timestamp: CheckoutEventTimestamp;
    }) {
      const account = yield* linkedAccount(input.reservationId, input.event);
      yield* analytics.capture({
        name: input.event,
        subject: Option.match(account, {
          onNone: () => ({
            kind: "record" as const,
            recordId: input.reservationId,
            occurrenceId: input.occurrenceId,
          }),
          onSome: (accountId) => ({
            kind: "account" as const,
            accountId,
            occurrenceId: input.occurrenceId,
          }),
        }),
        properties: input.properties,
        timestamp: input.timestamp,
      });
    });

    const reservationEvent =
      (event: ReservationLifecycleEvent) =>
      ({ reservation, timestamp }: ReservationEventInput) =>
        captureLifecycleEvent({
          event,
          reservationId: reservation.id,
          occurrenceId: reservation.id,
          properties: { reservation_id: reservation.id },
          timestamp,
        });

    const paymentEvent =
      (event: ReservationLifecycleEvent) =>
      (
        { attempt, timestamp }: PaymentEventInput,
        properties: ServerEventProperties = {}
      ) =>
        attempt.workspaceReservationId === null
          ? // Only pass purchases pay without a reservation. The privacy
            // notice says these events carry no identifier, so not even the
            // attempt's own ID is sent: order records and logs hold it
            // beside the buyer's.
            analytics.capture({
              name: event,
              subject: { kind: "unlinked" },
              properties: { ...paymentProperties(attempt), ...properties },
              timestamp,
            })
          : captureLifecycleEvent({
              event,
              reservationId: attempt.workspaceReservationId,
              occurrenceId: attempt.id,
              properties: {
                ...paymentProperties(attempt),
                reservation_id: attempt.workspaceReservationId,
                payment_attempt_id: attempt.id,
                ...properties,
              },
              timestamp,
            });

    const captureRequestEvent = (input: {
      readonly event: string;
      readonly checkoutAttemptId: CheckoutAttemptId;
      readonly result: string;
      readonly properties: ServerEventProperties;
      readonly timestamp: CheckoutEventTimestamp;
    }) =>
      analytics.capture({
        name: input.event,
        subject: {
          kind: "visitor",
          occurrenceId: input.checkoutAttemptId,
          result: input.result,
        },
        properties: input.properties,
        timestamp: input.timestamp,
      });

    const paymentFailed = paymentEvent("payment failed");

    return {
      reservationStarted: reservationEvent("reservation started"),
      reservationAbandoned: reservationEvent("reservation abandoned"),
      reservationCompleted: reservationEvent("reservation completed"),
      reservationFulfilled: reservationEvent("reservation fulfilled"),
      paymentStarted: paymentEvent("payment started"),
      paymentCompleted: paymentEvent("payment completed"),
      paymentAbandoned: paymentEvent("payment abandoned"),
      paymentFailed: ({ failureReason, ...input }) =>
        paymentFailed(input, { failure_reason: failureReason }),
      availabilityResult: ({ checkoutAttemptId, result, timestamp }) =>
        captureRequestEvent({
          event: "availability result",
          checkoutAttemptId,
          result,
          properties: { result },
          timestamp,
        }),
      prePaymentOutcome: ({ checkoutAttemptId, outcome, timestamp }) =>
        captureRequestEvent({
          event: "pre-payment outcome",
          checkoutAttemptId,
          result: outcome,
          properties: { outcome },
          timestamp,
        }),
    };
  })
);

/** Resolve ownership and consent through the caller's database and analytics. */
export const CheckoutAnalyticsOverServices = CheckoutAnalyticsDefault.pipe(
  Layer.provide(ReservationAnalyticsPerson.OverDatabase)
);

export const CheckoutAnalyticsOverDatabase = CheckoutAnalyticsOverServices.pipe(
  Layer.provide(WorkspaceServerAnalyticsLayer)
);

export const CheckoutAnalyticsLive = CheckoutAnalyticsOverDatabase.pipe(
  Layer.provide(WorkspaceDatabase.Default)
);

const paymentProperties = (
  attempt: PaymentLifecycleAttempt
): ServerEventProperties => ({
  currency: attempt.amount.currency,
  revenue: moneyMajorAmount(attempt.amount),
  provider: attempt.provider,
});
