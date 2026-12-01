import {
  getContractAt,
  maxLegalEvidencePerReservation,
  ReservationWithdrawalContracts,
} from "@deskohub/workspace-backend/features/reservation/backend/reservation-withdrawal-contracts";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import type { PaymentState, ReservationState } from "@/db/schema";
import type { CustomerAccountId } from "@/features/account/customer-account";
import { LegalEvidenceEventRepository } from "@/features/checkout/backend/repositories/legal-evidence-event.repository";
import { getConsumerWithdrawalPeriodCutoff } from "@/features/legal/early-performance";
import {
  ReservationCancellation,
  type ReservationCancellationFailureReason,
} from "@/features/reservation/backend/reservation-cancellation.service";
import { SeatingMapReleaseGate } from "@/features/reservation/backend/seating-map-release-gate";
import { WorkspaceReservationService } from "@/features/reservation/backend/workspace-reservation.service";
import {
  type StoredWorkspaceReservationDetails,
  type WorkspaceReservationId,
  workspaceReservationIdSchema,
} from "@/features/reservation/persistence-contracts";
import type { ReservationPurpose } from "@/features/reservation/reservation-purpose";
import {
  assessReservationWithdrawal,
  getReservationServiceSchedule,
} from "@/features/reservation/reservation-withdrawal";
import { WithdrawalRepository } from "@/features/withdrawal/backend/withdrawal.repository";
import { WithdrawalReleaseGate } from "@/features/withdrawal/backend/withdrawal-release-gate";
import {
  ContractCancellationError,
  type WithdrawableContractFamily,
} from "@/features/withdrawal/withdrawable-contract";
import type { WithdrawalAvailability } from "@/features/withdrawal/withdrawal-read-model";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";

const kind = "reservation" as const;

/**
 * Reservations as withdrawable contracts: cowork, meeting-room and office
 * bookings the signed-in customer authored. The contract is concluded when
 * the customer submits payment, the instant checkout records the accepted
 * terms; a withdrawal cancels the booking through the requested cancellation
 * lifecycle with the refund it owes.
 */
export class ReservationWithdrawals extends Context.Service<
  ReservationWithdrawals,
  WithdrawableContractFamily
>()("@deskohub-workspace/reservation/ReservationWithdrawals") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const contracts = yield* ReservationWithdrawalContracts;
      const cancellation = yield* ReservationCancellation;

      return {
        kind,
        find: contracts.find,
        cancel: Effect.fn("ReservationWithdrawals.cancel")(function* ({
          contractId,
          refundAmount,
          refundBasis,
        }) {
          const reservationId = Schema.decodeUnknownOption(
            workspaceReservationIdSchema
          )(contractId);
          if (Option.isNone(reservationId)) {
            return yield* new ContractCancellationError({
              kind,
              code: "reservation_invalid_id",
              transient: false,
              message: "The withdrawn reservation id is not valid.",
            });
          }
          const full = refundBasis.kind === "full";
          yield* cancellation
            .cancel({
              reservationId: reservationId.value,
              cause: "customer_withdrawal",
              // Every withdrawal owes exactly its refund, so a smaller Nexi
              // refund never settles it; a zero-total payment owes nothing.
              refund: {
                ...(refundAmount.value > 0 && {
                  targetValue: refundAmount.value,
                }),
                releasesPromotions: full,
              },
            })
            .pipe(
              Effect.mapError(
                (error) =>
                  new ContractCancellationError({
                    kind,
                    code: `reservation_${error.reason}`,
                    transient: transientCancellationReasons.has(error.reason),
                    message: error.message,
                    cause: error,
                  })
              )
            );
        }),
      } satisfies WithdrawableContractFamily;
    })
  );

  static Live = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        ReservationCancellation.Default.pipe(
          Layer.provide(WorkspaceReservationService.Default),
          Layer.provideMerge(WorkspaceReservationRepository.Default)
        ),
        ReservationWithdrawalContracts.ForProvidedDotypos
      )
    ),
    Layer.provide(
      Layer.mergeAll(
        WorkspaceDatabase.Default,
        WorkspaceDotyposLayer,
        SeatingMapReleaseGate.Live
      )
    )
  );
}

/**
 * Failures a moment's wait may clear: unreadable state, a provider error, a
 * claim another run holds, or confirmation still finishing. The others need
 * an administrator, though settlement keeps retrying them.
 */
const transientCancellationReasons: ReadonlySet<ReservationCancellationFailureReason> =
  new Set<ReservationCancellationFailureReason>([
    "reservation_unavailable",
    "details_unavailable",
    "claim_failed",
    "dotypos_failed",
    "record_failed",
    "changed",
    "delivery_in_progress",
    "confirmation_in_progress",
  ]);

/** A reservation as the account history lists it, for its withdrawal entry point. */
export type ListedReservation = {
  readonly id: WorkspaceReservationId;
  readonly authorAccountId: CustomerAccountId;
  readonly reservationState: ReservationState;
  readonly paymentState: PaymentState;
  readonly reservationPurpose: ReservationPurpose | null;
  readonly paidAt: Temporal.Instant | null;
  readonly reservationDetails: StoredWorkspaceReservationDetails;
  readonly reservedFrom: Temporal.Instant;
  readonly reservedUntil: Temporal.Instant;
};

interface IReservationWithdrawalAvailability {
  /**
   * Whether the account can withdraw from each listed reservation it
   * authored now, and when each period ends, while the online withdrawal
   * function is released; nothing while it isn't, or when the facts it
   * needs can't be read, since only the entry point depends on it.
   */
  readonly forReservations: (input: {
    readonly accountId: CustomerAccountId;
    readonly reservations: readonly ListedReservation[];
  }) => Effect.Effect<
    ReadonlyMap<WorkspaceReservationId, WithdrawalAvailability>
  >;
}

/** The withdrawal entry points of listed reservations. */
export class ReservationWithdrawalAvailability extends Context.Service<
  ReservationWithdrawalAvailability,
  IReservationWithdrawalAvailability
>()("@deskohub-workspace/reservation/ReservationWithdrawalAvailability") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const legalEvidence = yield* LegalEvidenceEventRepository;
      const withdrawals = yield* WithdrawalRepository;
      const gate = yield* WithdrawalReleaseGate;

      return {
        forReservations: Effect.fn(
          "ReservationWithdrawalAvailability.forReservations"
        )(
          function* ({ accountId, reservations }) {
            const empty = new Map<
              WorkspaceReservationId,
              WithdrawalAvailability
            >();
            const authored = reservations.filter(
              (reservation) =>
                reservation.authorAccountId === accountId &&
                reservation.reservationState === "confirmed" &&
                reservation.paymentState === "paid"
            );
            if (authored.length === 0 || !(yield* gate.isOpen)) return empty;
            const ids = authored.map(({ id }) => id);
            const [evidence, withdrawn] = yield* Effect.all(
              [
                legalEvidence.listForReservations({
                  workspaceReservationIds: ids,
                  limit: ids.length * maxLegalEvidencePerReservation,
                }),
                withdrawals.listWithdrawnContractIds({
                  kind,
                  contractIds: ids,
                }),
              ],
              { concurrency: "unbounded" }
            );
            const now = Temporal.Now.instant();
            return new Map(
              authored.flatMap((reservation) => {
                const contractAt =
                  getContractAt(
                    evidence.filter(
                      (event) => event.workspaceReservationId === reservation.id
                    )
                  ) ?? reservation.paidAt;
                if (!contractAt) return [];
                const assessment = assessReservationWithdrawal(
                  {
                    reservationState: reservation.reservationState,
                    paymentState: reservation.paymentState,
                    purpose: reservation.reservationPurpose,
                    contractAt,
                    // Whether the customer may withdraw doesn't depend on
                    // the amount, only the refund does.
                    paidAmount: { value: 0, exponent: 0, currency: "CZK" },
                    schedule: getReservationServiceSchedule(
                      reservation.reservationDetails,
                      reservation.reservedFrom,
                      reservation.reservedUntil
                    ),
                  },
                  now
                );
                return [
                  [
                    reservation.id,
                    {
                      eligible:
                        assessment.withdrawable &&
                        !withdrawn.has(reservation.id),
                      periodEndsAt:
                        getConsumerWithdrawalPeriodCutoff(
                          contractAt
                        ).toString(),
                    },
                  ] as const,
                ];
              })
            );
          },
          (effect) =>
            effect.pipe(
              Effect.tapError((error) =>
                Effect.logWarning(
                  "Reservation withdrawal availability unavailable"
                ).pipe(Effect.annotateLogs({ failureTag: error._tag }))
              ),
              Effect.orElseSucceed(
                () => new Map<WorkspaceReservationId, WithdrawalAvailability>()
              )
            )
        ),
      } satisfies IReservationWithdrawalAvailability;
    })
  );

  static ForProvidedGate = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        LegalEvidenceEventRepository.Default.pipe(
          Layer.provide(WorkspaceDatabase.Default)
        ),
        WithdrawalRepository.Live
      )
    )
  );
}
