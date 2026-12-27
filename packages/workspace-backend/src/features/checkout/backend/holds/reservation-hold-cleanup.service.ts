import { DotyposService, type DotyposWriteFailure } from "@deskohub/dotypos";
import type { PaymentAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import {
  findReservationOrderId,
  type WorkspaceReservationId,
} from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { unconfirmedHoldCreationLifetime } from "@deskohub/workspace-domain/features/reservation/reservation-hold-deadline";
import { Context, Data, Effect, Layer, Match, Predicate, Result } from "effect";
import { toStoredInstant } from "../../../../db/instant";
import { WorkspaceDatabaseAdvisoryLock } from "../../../../db/postgres-advisory-lock";
import { WorkspaceLockSections } from "../../../../db/workspace-locks";
import { holdOutcomeColumns } from "../../../reservation/backend/hold-outcome";
import {
  type ExpectedReservationHold,
  reservationLogFields,
  type WorkspaceReservation,
  WorkspaceReservationRepository,
} from "../../../reservation/backend/workspace-reservation.repository";
import { CheckoutAnalytics } from "../analytics/checkout-analytics.service";
import { isReusableAttemptState } from "../checkout/reusable-payment-attempt";
import {
  ProviderPaymentDeferral,
  ProviderPaymentFinalizationService,
  providerPaymentFinalizationLogFields,
} from "../payment/provider-payment-finalization.service";
import { unpaidOutcomeColumns } from "../payment/unpaid-outcome";
import { PaymentLifecycleRepository } from "../repositories/payment-lifecycle.repository";

import { QrPaymentRepository } from "../repositories/qr-payment.repository";
import {
  findUnconfirmedHold,
  isUnconfirmedHoldCreation,
} from "./unconfirmed-hold-creation";
import {
  HoldCancellationInProgress,
  UnpaidHoldRelease,
} from "./unpaid-hold-release.service";

class ReservationHoldCleanupError extends Data.TaggedError(
  "ReservationHoldCleanupError"
)<{
  readonly message: string;
  readonly cause?: unknown;
}> {
  static fromError(message: string) {
    return (cause: unknown) =>
      new ReservationHoldCleanupError({ message, cause });
  }
}

/**
 * Dotypos shows no booking yet for a creation whose reply was lost. It may
 * still arrive, so cleanup looks again at `recheckAt`.
 */
export class HoldCreationUnconfirmed extends Data.TaggedClass(
  "HoldCreationUnconfirmed"
)<{
  readonly recheckAt: Temporal.Instant;
}> {}

/** The least a cleanup waits before it looks for a lost booking again. */
const shortestRecheckMilliseconds = 60_000;

/** A provider payment belongs to the order the reservation is mirrored into. */
const requireReservationOrderId = (reservationId: WorkspaceReservationId) =>
  Effect.fromOption(
    findReservationOrderId(reservationId),
    () =>
      new ReservationHoldCleanupError({
        message: "The reservation has no order of its own.",
      })
  );

/** A held order's pending provider payment must be settled before its hold goes. */
const pendingProviderPayment = (active: WorkspaceReservation | null) =>
  active?.reservationState === "held" &&
  active.paymentState === "pending" &&
  active.activePaymentAttemptId
    ? { orderId: active.id, paymentAttemptId: active.activePaymentAttemptId }
    : null;

const dueReservationStates: ReadonlySet<string> = new Set([
  "held",
  "cancelling",
  "cancellation_failed",
]);

const expiredAsScheduled = (
  expiresAt: Temporal.Instant,
  scheduled: Temporal.Instant,
  now: Temporal.Instant
) =>
  toStoredInstant(expiresAt).equals(toStoredInstant(scheduled)) &&
  Temporal.Instant.compare(expiresAt, now) <= 0;

/**
 * The hold a cleanup scheduled for `holdExpiresAt` may release: the order's
 * current hold while it is unpaid, still has that deadline, and the deadline
 * has passed. Nothing once the order is paid, released, or carries another
 * deadline, as it does after its hold was replaced.
 */
const dueHold = (
  reservation: WorkspaceReservation | null,
  holdExpiresAt: Temporal.Instant,
  now: Temporal.Instant
): ExpectedReservationHold | undefined => {
  if (
    !reservation ||
    !dueReservationStates.has(reservation.reservationState) ||
    reservation.paymentState === "paid" ||
    reservation.holdOutcome === "left_for_staff" ||
    !reservation.dotyposReservationId ||
    !reservation.reservationHoldExpiresAt ||
    !expiredAsScheduled(
      reservation.reservationHoldExpiresAt,
      holdExpiresAt,
      now
    )
  ) {
    return undefined;
  }
  return {
    dotyposReservationId: reservation.dotyposReservationId,
    reservationHoldExpiresAt: reservation.reservationHoldExpiresAt,
  };
};

/**
 * - `not_due`: the order no longer carries the expired hold the cleanup was
 *   for, so it did nothing.
 * - `HoldCancellationInProgress`: another run's fresh claim is releasing the
 *   hold; cleanup comes back once that claim is stale.
 * - `HoldCreationUnconfirmed`: the reply to the hold's creation was lost and
 *   Dotypos shows no booking yet; cleanup looks again later.
 */
export type ReservationHoldCleanupOutcome =
  | "cancelled"
  | ProviderPaymentDeferral
  | HoldCancellationInProgress
  | HoldCreationUnconfirmed
  | "not_due"
  | "skipped";

export interface IReservationHoldCleanupService {
  /**
   * Releases the order's expired hold under the order's lock section, which
   * late-payment recovery also holds: settles a pending provider payment
   * first, then claims and cancels the hold. `holdExpiresAt` is the deadline
   * the cleanup was scheduled for, rechecked under the lock and required by
   * the claim.
   */
  readonly cancelOrderHold: (input: {
    readonly orderId: WorkspaceReservationId;
    readonly holdExpiresAt: Temporal.Instant;
    readonly checkedAt?: Temporal.Instant;
    /** An earlier release failed, and staff may have taken the booking over. */
    readonly retriesFailedRelease?: boolean;
  }) => Effect.Effect<
    ReservationHoldCleanupOutcome,
    ReservationHoldCleanupError
  >;
  readonly sweepExpiredHolds: (input: {
    readonly now: Temporal.Instant;
    readonly limit: number;
  }) => Effect.Effect<
    {
      readonly cancelled: number;
      readonly skipped: number;
      readonly failed: number;
    },
    ReservationHoldCleanupError
  >;
}

type ResumePaidHold = (
  orderId: WorkspaceReservationId,
  paymentAttemptId: PaymentAttemptId
) => Effect.Effect<"skipped" | "not_due", Error>;

export class ReservationHoldCleanupService extends Context.Service<
  ReservationHoldCleanupService,
  IReservationHoldCleanupService
>()("ReservationHoldCleanupService") {
  static Default = makeReservationHoldCleanupServiceLayer(this);

  /** A queue without a background sweep must recover the handoff on redelivery. */
  static withPaidHoldRecovery(resume: ResumePaidHold) {
    return makeReservationHoldCleanupServiceLayer(
      ReservationHoldCleanupService,
      resume
    );
  }
}

function makeReservationHoldCleanupServiceLayer(
  service: typeof ReservationHoldCleanupService,
  resumePaidHold?: ResumePaidHold
) {
  return Layer.effect(
    service,
    Effect.gen(function* () {
      const reservations = yield* WorkspaceReservationRepository;
      const paymentLifecycle = yield* PaymentLifecycleRepository;
      const qrPayments = yield* QrPaymentRepository;
      const finalization = yield* ProviderPaymentFinalizationService;
      const holdRelease = yield* UnpaidHoldRelease;
      const checkoutAnalytics = yield* CheckoutAnalytics;
      const advisoryLock = yield* WorkspaceDatabaseAdvisoryLock;
      const dotypos = yield* DotyposService;

      const loadOrder = (orderId: WorkspaceReservationId) =>
        reservations
          .findById(orderId)
          .pipe(
            Effect.mapError(
              ReservationHoldCleanupError.fromError(
                "Reservation hold cancellation state could not be loaded."
              )
            )
          );

      const recordSkippedCleanupAttempt = (input: {
        readonly orderId: WorkspaceReservationId;
        readonly checkedAt?: Temporal.Instant;
      }) =>
        input.checkedAt
          ? reservations
              .recordHoldCleanupSkipped({
                id: input.orderId,
                holdExpiredAt: input.checkedAt,
              })
              .pipe(
                Effect.mapError(
                  ReservationHoldCleanupError.fromError(
                    "Skipped reservation hold cleanup marker could not be stored."
                  )
                )
              )
          : Effect.void;

      // Expires an attempt the provider verified abandoned or left unfinished
      // at the bank; a skip when the attempt changed state meanwhile, nothing
      // when the hold can go.
      const expireUnsettledPaymentAttempt = Effect.fnUntraced(
        function* (input: {
          readonly orderId: WorkspaceReservationId;
          readonly checkedAt?: Temporal.Instant;
          readonly paymentAttemptId: PaymentAttemptId;
          readonly reason: "abandoned" | "bank_step_unfinished";
        }) {
          const { orderId, paymentAttemptId, reason } = input;
          yield* Effect.logInfo(
            "Reservation hold cancellation expiring payment attempt",
            { reason }
          );
          const expired = yield* paymentLifecycle
            .markTerminal({
              id: paymentAttemptId,
              orderId: yield* requireReservationOrderId(orderId),
              state: "expired",
              ...unpaidOutcomeColumns(reason),
            })
            .pipe(
              Effect.tapError((cause) =>
                Effect.logWarning(
                  "Reservation hold cancellation payment attempt expiration failed",
                  {
                    orderId,
                    paymentAttemptId,
                    cause,
                  }
                )
              ),
              Effect.catchTag("PaymentLifecycleStateError", () =>
                Effect.succeed(undefined)
              ),
              Effect.mapError(
                ReservationHoldCleanupError.fromError(
                  "Payment attempt expiration failed during hold cleanup."
                )
              )
            );
          if (!expired) {
            yield* Effect.logWarning(
              "Reservation hold cancellation skipped: payment attempt state changed"
            );
            yield* recordSkippedCleanupAttempt(input);
            return "skipped" as const;
          }
          yield* Effect.annotateLogsScoped({
            paymentAttemptExpirationChanged: expired.changed,
          });
          yield* Effect.logInfo(
            "Reservation hold cancellation expired payment attempt",
            { reason }
          );
          return undefined;
        }
      );

      // Settles a held order's pending provider payment first: the cleanup
      // outcome when the payment keeps the hold, nothing when it can go. In a
      // shared window the caller expires the payment, so an unfinished bank
      // step is returned to it.
      const settlePendingProviderPayment = Effect.fnUntraced(function* (input: {
        readonly orderId: WorkspaceReservationId;
        readonly checkedAt?: Temporal.Instant;
        readonly paymentAttemptId: PaymentAttemptId;
        readonly sharedWindowCutoff?: Temporal.Instant;
        readonly requeueRecovery?: boolean;
      }) {
        yield* Effect.logInfo(
          "Reservation hold cancellation provider finalization started"
        );
        const result = yield* finalization
          .finalizePendingProviderPayment({
            orderId: yield* requireReservationOrderId(input.orderId),
            paymentAttemptId: input.paymentAttemptId,
            ...(input.checkedAt && {
              abandonmentCheckedAt: input.checkedAt,
            }),
            ...(input.sharedWindowCutoff && {
              sharedWindowCutoff: input.sharedWindowCutoff,
            }),
          })
          .pipe(
            Effect.mapError(
              ReservationHoldCleanupError.fromError(
                "Payment lifecycle finalization failed during hold cleanup."
              )
            )
          );
        yield* Effect.annotateLogsScoped(
          providerPaymentFinalizationLogFields(result)
        );
        yield* Effect.logInfo(
          "Reservation hold cancellation provider finalization completed"
        );

        if (result === "recovery_pending") return "skipped" as const;
        if (input.requeueRecovery && result === "not_pending") return undefined;

        if (result === "paid") {
          yield* Effect.logWarning(
            "Reservation hold cancellation skipped: provider finalized paid"
          );
          return "skipped" as const;
        }
        if (result instanceof ProviderPaymentDeferral) {
          yield* Effect.logInfo(
            "Reservation hold cancellation deferred: empty provider order is inside abandonment window",
            { abandonmentCutoff: result.abandonmentCutoff }
          );
          return result;
        }
        if (result === "abandoned" || result === "bank_step_unfinished") {
          if (!input.sharedWindowCutoff)
            return yield* expireUnsettledPaymentAttempt({
              ...input,
              reason: result,
            });
          return result === "abandoned" ? undefined : result;
        }
        if (result !== "terminal") {
          yield* Effect.logWarning(
            "Reservation hold cancellation skipped: payment outcome unconfirmed"
          );
          yield* recordSkippedCleanupAttempt(input);
          // The provider didn't answer, so the cleanup queue asks it again.
          if (result === "provider_verification_failed") {
            return yield* new ReservationHoldCleanupError({
              message: "The payment provider could not be asked.",
              cause: result,
            });
          }
          return "skipped" as const;
        }
        return undefined;
      });

      const dotyposReleaseFailed = (cause: DotyposWriteFailure) =>
        Effect.logError("Dotypos reservation hold cancellation failed", {
          cause,
        }).pipe(
          Effect.andThen(
            Effect.fail(
              new ReservationHoldCleanupError({
                message: "Dotypos reservation hold could not be cancelled.",
                cause,
              })
            )
          )
        );

      // Cleanup claims the hold, then cancels it only while Dotypos still
      // keeps it NEW. A hold Dotypos kept is left for an operator: the
      // release moved it to `cancellation_failed`, and the skip acknowledges
      // the queued cleanup. The nightly sweep tries it again from a day after
      // the deadline, unless staff confirmed or changed the booking.
      const releaseExpiredHold = Effect.fnUntraced(function* (input: {
        readonly orderId: WorkspaceReservationId;
        readonly expectedHold: ExpectedReservationHold;
        readonly checkedAt?: Temporal.Instant;
        readonly retriesFailedRelease?: boolean;
      }) {
        const outcome = yield* holdRelease
          .release({
            reason: input.retriesFailedRelease
              ? "failed_release"
              : "hold_expired",
            reservationId: input.orderId,
            expectedHold: input.expectedHold,
            holdExpiredAt: input.checkedAt,
          })
          .pipe(
            Effect.catchTags({
              DotyposUnavailable: dotyposReleaseFailed,
              DotyposRejected: dotyposReleaseFailed,
              DotyposUncertain: dotyposReleaseFailed,
            }),
            Effect.mapError((cause) =>
              cause instanceof ReservationHoldCleanupError
                ? cause
                : new ReservationHoldCleanupError({
                    message: "Reservation hold could not be released.",
                    cause,
                  })
            )
          );
        if (outcome === "state_changed") {
          yield* Effect.logWarning(
            "Reservation hold cancellation marker skipped: reservation state changed",
            { orderId: input.orderId }
          );
        }
        if (Predicate.isString(outcome)) {
          // The old deadline was read before admission committed. The
          // compare-and-set leaves the new hold alone; redeliver this job
          // against the admitted window instead of acknowledging it.
          if (qrPayments) {
            const latest = yield* loadOrder(input.orderId);
            if (
              latest?.reservationState === "held" &&
              latest.paymentState === "pending" &&
              latest.reservationHoldExpiresAt
            ) {
              const window = yield* qrPayments
                .findPaymentWindow(input.orderId)
                .pipe(
                  Effect.mapError(
                    ReservationHoldCleanupError.fromError(
                      "Payment window could not be loaded."
                    )
                  )
                );
              const latestCutoff = toStoredInstant(
                latest.reservationHoldExpiresAt
              );
              if (
                window &&
                latestCutoff.equals(toStoredInstant(window.expiresAt)) &&
                !latestCutoff.equals(
                  toStoredInstant(input.expectedHold.reservationHoldExpiresAt)
                )
              ) {
                return new ProviderPaymentDeferral({
                  abandonmentCutoff: window.expiresAt,
                });
              }
            }
          }
          return "skipped" as const;
        }
        if (outcome instanceof HoldCancellationInProgress) {
          return outcome;
        }
        if ("refused" in outcome) {
          yield* Effect.logError(
            "Reservation hold cancellation refused: Dotypos kept the hold",
            { orderId: input.orderId, dotyposStatus: outcome.refused }
          );
          return "skipped" as const;
        }
        yield* Effect.logInfo("Reservation hold marked cancelled");
        yield* checkoutAnalytics.reservationAbandoned({
          reservation: outcome.released,
          timestamp: outcome.cancelledAt,
        });
        return "cancelled" as const;
      });

      // Settles a creation whose reply was lost. The booking Dotypos made is
      // attached as the reservation's expired hold, so the ordinary release
      // below decides about it: `NEW` is cancelled, a confirmed one is kept
      // for staff. Nothing here cancels.
      const settleUnconfirmedCreation = Effect.fnUntraced(
        function* (
          reservation: WorkspaceReservation,
          holdExpiresAt: Temporal.Instant,
          checkedAt: Temporal.Instant
        ) {
          const { id, updatedAt: attemptedAt } = reservation;
          const hold = yield* findUnconfirmedHold(reservation).pipe(
            Effect.provideService(DotyposService, dotypos)
          );
          if (hold.kind === "none") {
            const lookupsEndAt = attemptedAt.add(
              unconfirmedHoldCreationLifetime
            );
            if (Temporal.Instant.compare(checkedAt, lookupsEndAt) < 0) {
              yield* Effect.logInfo(
                "Unconfirmed reservation hold not found in Dotypos yet"
              );
              // Each wait doubles the time since the lost reply.
              return new HoldCreationUnconfirmed({
                recheckAt: checkedAt.add({
                  milliseconds: Math.max(
                    checkedAt.epochMilliseconds - attemptedAt.epochMilliseconds,
                    shortestRecheckMilliseconds
                  ),
                }),
              });
            }
            yield* reservations.expireHoldCreation({
              id,
              attemptedAt,
              expiredAt: checkedAt,
            });
            yield* Effect.logInfo(
              "Unconfirmed reservation hold never appeared"
            );
            return "skipped" as const;
          }
          if (hold.kind === "staff") {
            yield* reservations.markAttachFailedCancellationRequired({
              id,
              claimedAt: attemptedAt,
              dotyposReservationId: hold.record.id,
              reservationCreatedAt: checkedAt,
              ...holdOutcomeColumns("left_for_staff"),
            });
            return "skipped" as const;
          }
          yield* reservations.attachHold({
            id,
            claimedAt: attemptedAt,
            dotyposReservationId: hold.record.id,
            reservationCreatedAt: checkedAt,
            reservationHoldExpiresAt: holdExpiresAt,
          });
          yield* Effect.logInfo("Unconfirmed reservation hold found");
          return undefined;
        },
        // The customer's retry settled it first; the due check decides.
        Effect.catchTag("WorkspaceReservationStateError", () =>
          Effect.succeed(undefined)
        ),
        Effect.mapError(
          ReservationHoldCleanupError.fromError(
            "Unconfirmed reservation hold could not be settled."
          )
        )
      );

      const cancelOrderHold = Effect.fn(
        "reservationHoldCleanup.cancelOrderHold"
      )(
        function* (input: {
          readonly orderId: WorkspaceReservationId;
          readonly holdExpiresAt: Temporal.Instant;
          readonly checkedAt?: Temporal.Instant;
          readonly retriesFailedRelease?: boolean;
        }) {
          yield* Effect.logInfo("Reservation hold cancellation started");

          const checkedAt = input.checkedAt ?? Temporal.Now.instant();
          const loaded = yield* loadOrder(input.orderId);
          const unconfirmed =
            loaded &&
            isUnconfirmedHoldCreation(loaded, checkedAt) &&
            Temporal.Instant.compare(input.holdExpiresAt, checkedAt) <= 0;
          if (unconfirmed) {
            const outcome = yield* settleUnconfirmedCreation(
              loaded,
              input.holdExpiresAt,
              checkedAt
            );
            if (outcome) return outcome;
          }
          const active = unconfirmed ? yield* loadOrder(input.orderId) : loaded;
          // A try moved past the creation meanwhile, so nobody else takes it.
          if (
            unconfirmed &&
            active &&
            isUnconfirmedHoldCreation(active, checkedAt)
          ) {
            return new HoldCreationUnconfirmed({
              recheckAt: checkedAt.add({
                milliseconds: shortestRecheckMilliseconds,
              }),
            });
          }
          yield* Effect.annotateLogsScoped(reservationLogFields(active));
          yield* Effect.logDebug(
            "Reservation hold cancellation active reservation loaded"
          );
          // A previous delivery may have committed payment but lost the reply
          // from the queue. Retry only that hold, still under the order lock.
          if (
            resumePaidHold &&
            active?.paymentState === "paid" &&
            active.reservationState === "held" &&
            active.holdOutcome === null &&
            active.fulfillmentState === "not_started" &&
            active.activePaymentAttemptId &&
            active.reservationHoldExpiresAt &&
            expiredAsScheduled(
              active.reservationHoldExpiresAt,
              input.holdExpiresAt,
              checkedAt
            )
          ) {
            return yield* resumePaidHold(
              active.id,
              active.activePaymentAttemptId
            ).pipe(
              Effect.mapError(
                ReservationHoldCleanupError.fromError(
                  "The paid hold could not be handed off for fulfillment."
                )
              )
            );
          }
          const window = active
            ? yield* qrPayments
                .findPaymentWindow(input.orderId)
                .pipe(
                  Effect.mapError(
                    ReservationHoldCleanupError.fromError(
                      "Payment window could not be loaded."
                    )
                  )
                )
            : undefined;
          const sharedHold =
            window &&
            active?.reservationHoldExpiresAt &&
            toStoredInstant(active.reservationHoldExpiresAt).equals(
              toStoredInstant(window.expiresAt)
            );
          if (
            sharedHold &&
            active.paymentState !== "paid" &&
            dueReservationStates.has(active.reservationState) &&
            Temporal.Instant.compare(window.expiresAt, checkedAt) > 0
          ) {
            return new ProviderPaymentDeferral({
              abandonmentCutoff: window.expiresAt,
            });
          }
          const expectedHold = dueHold(
            active,
            sharedHold ? window.expiresAt : input.holdExpiresAt,
            checkedAt
          );
          if (!expectedHold) {
            yield* Effect.logInfo(
              "Reservation hold cancellation skipped: hold not due"
            );
            return "not_due" as const;
          }

          if (sharedHold) {
            let bankStepUnfinished = false;
            const card = yield* qrPayments
              .findCardAttempt(input.orderId)
              .pipe(
                Effect.mapError(
                  ReservationHoldCleanupError.fromError(
                    "Card attempt could not be loaded."
                  )
                )
              );
            if (card) {
              const requeueRecovery =
                active.paymentState === "expired" &&
                card.id === active.activePaymentAttemptId;
              if (
                requeueRecovery ||
                (active.paymentState === "pending" &&
                  isReusableAttemptState(card.state))
              ) {
                const outcome = yield* settlePendingProviderPayment({
                  orderId: input.orderId,
                  paymentAttemptId: card.id,
                  checkedAt,
                  sharedWindowCutoff: window.expiresAt,
                  requeueRecovery,
                });
                bankStepUnfinished = outcome === "bank_step_unfinished";
                if (outcome && outcome !== "bank_step_unfinished")
                  return outcome;
              }
            }

            const expired = yield* paymentLifecycle
              .expirePublicPaymentWindow({
                orderId: window.orderId,
                checkedAt,
                bankStepUnfinished,
              })
              .pipe(
                Effect.mapError(
                  ReservationHoldCleanupError.fromError(
                    "Payment window could not be expired."
                  )
                )
              );
            return expired
              ? yield* releaseExpiredHold({ ...input, expectedHold })
              : ("skipped" as const);
          }

          const pendingPayment = pendingProviderPayment(active);
          if (pendingPayment) {
            const settled = yield* settlePendingProviderPayment({
              ...pendingPayment,
              checkedAt: input.checkedAt,
            });
            if (settled && settled !== "bank_step_unfinished") {
              return settled;
            }
          }

          return yield* releaseExpiredHold({ ...input, expectedHold });
        },
        (effect, input) =>
          effect.pipe(
            WorkspaceLockSections.reservationOrder(input.orderId),
            Effect.provideService(WorkspaceDatabaseAdvisoryLock, advisoryLock),
            Effect.mapError((cause) =>
              cause instanceof ReservationHoldCleanupError
                ? cause
                : new ReservationHoldCleanupError({
                    message: "The order's lock section could not be held.",
                    cause,
                  })
            ),
            Effect.scoped,
            Effect.annotateLogs(input)
          )
      );

      return ReservationHoldCleanupService.of({
        cancelOrderHold,
        sweepExpiredHolds: Effect.fn(
          "reservationHoldCleanup.sweepExpiredHolds"
        )(
          function* (input) {
            yield* Effect.logInfo("Expired reservation hold sweep started");

            const expiredHolds = yield* reservations
              .selectExpiredHolds(input)
              .pipe(
                Effect.tapError((cause) =>
                  Effect.logError("Expired reservation hold selection failed", {
                    cause,
                  })
                ),
                Effect.mapError(
                  ReservationHoldCleanupError.fromError(
                    "Expired reservation holds could not be selected."
                  )
                )
              );
            // The expired holds still get their sweep when one of these fails.
            const overdueCreations = yield* reservations
              .selectOverdueHoldCreations(input)
              .pipe(
                Effect.tapError((cause) =>
                  Effect.logError("Overdue hold creation selection failed", {
                    cause,
                  })
                ),
                Effect.orElseSucceed(() => [])
              );
            const failedReleases = yield* reservations
              .selectFailedHoldReleases(input)
              .pipe(
                Effect.tapError((cause) =>
                  Effect.logError("Failed hold release selection failed", {
                    cause,
                  })
                ),
                Effect.orElseSucceed(() => [])
              );
            const orders = [
              ...expiredHolds,
              ...overdueCreations,
              ...failedReleases,
            ];
            yield* Effect.annotateLogsScoped({ orderCount: orders.length });
            yield* Effect.logInfo(
              "Expired reservation hold sweep selection completed",
              {
                count: orders.length,
              }
            );
            let cancelled = 0;
            let skipped = 0;
            let failed = 0;

            // Each unconfirmed creation or failed release costs a lookup, so an
            // unreachable Dotypos ends its list; the next sweep continues. A
            // lookup that fails for its own reason keeps only its own
            // reservation. One list's end never keeps the next from starting.
            const lists = [
              { holds: expiredHolds, endsWhenUnreachable: false },
              { holds: overdueCreations, endsWhenUnreachable: true },
              { holds: failedReleases, endsWhenUnreachable: true },
            ];
            for (const list of lists) {
              for (const order of list.holds) {
                yield* Effect.logInfo(
                  "Expired reservation hold cleanup started",
                  {
                    orderId: order.id,
                  }
                );
                // The selection only returns holds with a deadline.
                if (!order.reservationHoldExpiresAt) {
                  skipped += 1;
                  continue;
                }
                const result = yield* cancelOrderHold({
                  orderId: order.id,
                  holdExpiresAt: order.reservationHoldExpiresAt,
                  checkedAt: input.now,
                  retriesFailedRelease: list.holds === failedReleases,
                }).pipe(Effect.result);
                yield* Match.value(result).pipe(
                  Match.tag(
                    "Success",
                    Effect.fn(function* ({ success }) {
                      if (success === "cancelled") cancelled += 1;
                      else skipped += 1;
                      yield* Effect.logInfo(
                        "Expired reservation hold cleanup completed",
                        {
                          orderId: order.id,
                          result: success,
                        }
                      );
                    })
                  ),
                  Match.tag(
                    "Failure",
                    Effect.fn(function* ({ failure }) {
                      failed += 1;
                      yield* Effect.logError(
                        "Expired reservation hold cleanup failed",
                        {
                          orderId: order.id,
                          cause: failure,
                        }
                      );
                    })
                  ),
                  Match.exhaustive
                );
                if (
                  list.endsWhenUnreachable &&
                  Result.isFailure(result) &&
                  Predicate.isTagged(result.failure.cause, "DotyposUnavailable")
                ) {
                  break;
                }
              }
            }

            const summary = { cancelled, skipped, failed };
            yield* Effect.logInfo(
              "Expired reservation hold sweep completed",
              summary
            );
            return summary;
          },
          (effect, input) =>
            effect.pipe(Effect.scoped, Effect.annotateLogs(input))
        ),
      });
    })
  );
}
