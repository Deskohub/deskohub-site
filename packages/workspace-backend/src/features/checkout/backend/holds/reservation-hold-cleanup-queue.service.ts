import {
  ReservationHoldCleanupScheduleService as CleanupScheduler,
  ReservationHoldCleanupScheduleError,
} from "@deskohub/workspace-backend/features/checkout/backend/holds/reservation-hold-cleanup-scheduler";
import { Data, Effect, Layer } from "effect";
import { QueueRedelivery } from "../../../../shared/backend/queue/queue-consumer";
import {
  QueuePublisher,
  type QueuePublishOutcome,
} from "../../../../shared/backend/queue/queue-publisher";
import { ProviderPaymentDeferral } from "../payment/provider-payment-finalization.service";
import {
  HoldCreationUnconfirmed,
  type ReservationHoldCleanupOutcome,
  ReservationHoldCleanupService,
} from "./reservation-hold-cleanup.service";
import {
  type ReservationHoldCleanupSchedulePayload,
  reservationHoldCleanupTopic,
} from "./reservation-hold-cleanup-topic";
import { HoldCancellationInProgress } from "./unpaid-hold-release.service";

/** Redelivers the message once the provider's abandonment window ends. */
class ReservationHoldCleanupDeferredError extends Data.TaggedError(
  "ReservationHoldCleanupDeferredError"
)<{
  readonly redeliverAt: Temporal.Instant;
}> {}

const enqueueOutcomeMessages = {
  duplicate: "Reservation hold cleanup was already enqueued",
  published: "Reservation hold cleanup enqueued",
} satisfies Record<QueuePublishOutcome, string>;

export class ReservationHoldCleanupScheduleService extends CleanupScheduler {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const publisher = yield* QueuePublisher;
      return {
        enqueueCleanup: Effect.fn(
          "reservationHoldCleanupSchedule.enqueueCleanup"
        )(function* (input) {
          const schedule = { ...input, now: Temporal.Now.instant() };
          const publication = reservationHoldCleanupTopic.publication(schedule);
          // Keeps the log fields these lines had before the topic definition.
          const message = {
            topic: publication.topic,
            payload: publication.message,
            options: publication.options,
          };
          yield* Effect.logInfo("Reservation hold cleanup enqueue started", {
            message,
          });

          const outcome = yield* reservationHoldCleanupTopic
            .publish(schedule)
            .pipe(
              Effect.provideService(QueuePublisher, publisher),
              Effect.mapError((error) =>
                ReservationHoldCleanupScheduleError.fromError(
                  "Reservation hold cleanup could not be enqueued."
                )(error.cause)
              )
            );

          yield* Effect.logInfo(enqueueOutcomeMessages[outcome], { message });
        }),
      };
    })
  );
}

/** A delivery exactly at the deadline is still on time. */
const isPastCleanupDeadline = (
  payload: ReservationHoldCleanupSchedulePayload,
  now: Temporal.Instant
) =>
  payload.cleanupDeadlineIso !== undefined &&
  Temporal.Instant.compare(
    now,
    Temporal.Instant.from(payload.cleanupDeadlineIso)
  ) > 0;

const acknowledgePastCleanupDeadline = (
  payload: ReservationHoldCleanupSchedulePayload,
  now: Temporal.Instant
) =>
  Effect.logWarning(
    "Reservation hold cleanup queue message acknowledged: past its cleanup deadline",
    { payload, checkedAt: now }
  ).pipe(Effect.as("past_deadline" as const));

/** Cleans up a delivery already accepted against its cleanup deadline. */
export const cleanUpScheduledHold = Effect.fn(
  "reservationHoldCleanupSchedule.processMessage"
)(function* (
  payload: ReservationHoldCleanupSchedulePayload,
  now = Temporal.Now.instant()
) {
  const reservationHoldExpiresAt = Temporal.Instant.from(
    payload.reservationHoldExpiresAtIso
  );

  const cleanup = yield* ReservationHoldCleanupService;
  const outcome = yield* cleanup
    .cancelOrderHold({
      orderId: payload.orderId,
      holdExpiresAt: reservationHoldExpiresAt,
      checkedAt: now,
    })
    .pipe(
      Effect.mapError(
        ReservationHoldCleanupScheduleError.fromError(
          "Queued reservation hold cleanup failed."
        )
      )
    );

  if (outcome === "not_due") {
    yield* Effect.logInfo(
      "Reservation hold cleanup queue message ignored: reservation not due",
      { payload }
    );
    return "ignored" as const;
  }

  if (outcome instanceof ProviderPaymentDeferral) {
    yield* Effect.logInfo(
      "Reservation hold cleanup queue message deferred until provider cutoff",
      { payload, abandonmentCutoff: outcome.abandonmentCutoff }
    );
    return yield* new ReservationHoldCleanupDeferredError({
      redeliverAt: outcome.abandonmentCutoff,
    });
  }

  if (outcome instanceof HoldCancellationInProgress) {
    yield* Effect.logInfo(
      "Reservation hold cleanup queue message deferred until another run's claim is stale",
      { payload, staleAt: outcome.staleAt }
    );
    return yield* new ReservationHoldCleanupDeferredError({
      redeliverAt: outcome.staleAt,
    });
  }

  if (outcome instanceof HoldCreationUnconfirmed) {
    yield* Effect.logInfo(
      "Reservation hold cleanup queue message deferred until the lost booking is looked up again",
      { payload, recheckAt: outcome.recheckAt }
    );
    return yield* new ReservationHoldCleanupDeferredError({
      redeliverAt: outcome.recheckAt,
    });
  }

  return outcome satisfies ReservationHoldCleanupOutcome;
});

/** Runs `cleanUp` unless the delivery was received past its cleanup deadline. */
export const unlessPastCleanupDeadline = <A, E, R>(
  payload: ReservationHoldCleanupSchedulePayload,
  receivedAt: Temporal.Instant,
  cleanUp: Effect.Effect<A, E, R>
) =>
  isPastCleanupDeadline(payload, receivedAt)
    ? acknowledgePastCleanupDeadline(payload, receivedAt)
    : cleanUp;

/** Classifies a failed delivery; the route's Layer failures stay unclassified. */
export const reservationHoldCleanupRedelivery = (cause: unknown) =>
  cause instanceof ReservationHoldCleanupDeferredError
    ? QueueRedelivery.At({ instant: cause.redeliverAt })
    : QueueRedelivery.Default();

/**
 * The queue delivery: the receive instant alone decides the cleanup deadline,
 * before `dependencies` are built, so a late delivery never retries even when
 * they can't be. An accepted delivery's cleanup reads its own clock once they
 * are built.
 */
export const reservationHoldCleanupConsumer = <ROut, E, RIn>(
  dependencies: Layer.Layer<ROut | ReservationHoldCleanupService, E, RIn>
) =>
  reservationHoldCleanupTopic.consume(
    (message) =>
      unlessPastCleanupDeadline(
        message,
        Temporal.Now.instant(),
        cleanUpScheduledHold(message).pipe(Effect.provide(dependencies))
      ),
    reservationHoldCleanupRedelivery
  );
