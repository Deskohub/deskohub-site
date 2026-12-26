import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import {
  type StoredWorkspaceReservationDetails,
  type WorkspaceReservationId,
  workspaceReservationIdSchema,
} from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import type { ReservationPurpose } from "@deskohub/workspace-domain/features/reservation/reservation-purpose";
import type { WithdrawalAvailability } from "@deskohub/workspace-domain/features/withdrawal/withdrawal-read-model";
import { and, eq } from "drizzle-orm";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import {
  contractWithdrawals,
  type PaymentState,
  type ReservationState,
} from "../../../db/schema";
import { InvoiceCancellationService } from "../../accounting/invoice-cancellation.service";
import { LegalEvidenceEventRepository } from "../../checkout/backend/repositories/legal-evidence-event.repository";
import { WithdrawalRepository } from "../../withdrawal/backend/withdrawal.repository";
import { WithdrawalReleaseGate } from "../../withdrawal/backend/withdrawal-release-gate";
import {
  ContractCancellationError,
  type WithdrawableContractFamily,
} from "../../withdrawal/withdrawable-contract";
import {
  assessReservationWithdrawal,
  getReservationServiceSchedule,
  getReservationWithdrawalPeriodEnd,
} from "../reservation-withdrawal";
import {
  ReservationCancellation,
  type ReservationCancellationFailureReason,
} from "./reservation-cancellation.service";
import {
  hasRequestedEarlyPerformance,
  maxLegalEvidencePerReservation,
  ReservationWithdrawalContracts,
} from "./reservation-withdrawal-contracts";

const kind = "reservation" as const;

/**
 * Reservations as withdrawable contracts: cowork, meeting-room and office
 * bookings the signed-in customer authored. A withdrawal cancels the booking
 * through the requested cancellation lifecycle with the refund it owes.
 */
export class ReservationWithdrawals extends Context.Service<
  ReservationWithdrawals,
  WithdrawableContractFamily
>()("@deskohub-workspace/reservation/ReservationWithdrawals") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const { db } = yield* WorkspaceDatabase;
      const contracts = yield* ReservationWithdrawalContracts;
      const cancellation = yield* ReservationCancellation;
      const invoiceCancellations = yield* InvoiceCancellationService;

      return {
        kind,
        find: contracts.find,
        cancel: Effect.fn("ReservationWithdrawals.cancel")(function* ({
          contractId,
          withdrawalId,
          accountId,
          submittedAt,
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
          const resolvedFacts =
            withdrawalId && accountId && submittedAt
              ? { withdrawalId, accountId, submittedAt }
              : yield* db
                  .select({
                    withdrawalId: contractWithdrawals.id,
                    accountId: contractWithdrawals.customerAccountId,
                    submittedAt: contractWithdrawals.submittedAt,
                  })
                  .from(contractWithdrawals)
                  .where(
                    and(
                      eq(contractWithdrawals.contractKind, kind),
                      eq(contractWithdrawals.contractId, reservationId.value)
                    )
                  )
                  .limit(1)
                  .pipe(
                    Effect.map((rows) => rows[0] ?? null),
                    Effect.mapError(
                      (cause) =>
                        new ContractCancellationError({
                          kind,
                          code: "reservation_withdrawal_lookup_failed",
                          transient: true,
                          message:
                            "The reservation withdrawal record could not be loaded.",
                          cause,
                        })
                    )
                  );
          const full = refundBasis.kind === "full";
          const result = yield* cancellation
            .cancelWith(
              {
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
              },
              () =>
                Effect.succeed({
                  claimed: () => Effect.void,
                  completed: () =>
                    resolvedFacts
                      ? invoiceCancellations.recordForWithdrawal({
                          reservationId: reservationId.value,
                          withdrawalId: resolvedFacts.withdrawalId,
                          accountId: resolvedFacts.accountId,
                          refundAmount,
                          isFullWithdrawal: full,
                          submittedAt: resolvedFacts.submittedAt,
                        })
                      : Effect.succeed(null),
                  failed: () => Effect.void,
                })
            )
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
          if (result.outcome === "cancelled") {
            yield* invoiceCancellations.deliverWithdrawalNotices(
              result.recorded
            );
          } else if (resolvedFacts) {
            // Replay after an earlier cancellation (or crash during notice
            // delivery): ensures the credit note exists once and retries any
            // pending or failed notices.
            yield* invoiceCancellations
              .reconcileForWithdrawal({
                reservationId: reservationId.value,
                withdrawalId: resolvedFacts.withdrawalId,
                accountId: resolvedFacts.accountId,
                refundAmount,
                isFullWithdrawal: full,
                submittedAt: resolvedFacts.submittedAt,
              })
              .pipe(
                Effect.mapError(
                  (error) =>
                    new ContractCancellationError({
                      kind,
                      code: `reservation_invoice_${error.code}`,
                      transient: error.code === "persistence_failed",
                      message: error.message,
                      cause: error,
                    })
                )
              );
          }
        }),
      } satisfies WithdrawableContractFamily;
    })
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
    "confirmation_in_progress",
  ]);

/** A reservation as the account history lists it, for its withdrawal entry point. */
export type ListedReservation = {
  readonly id: WorkspaceReservationId;
  readonly authorAccountId: CustomerAccountId;
  readonly reservationState: ReservationState;
  readonly paymentState: PaymentState;
  readonly reservationPurpose: ReservationPurpose | null;
  /** When the confirmation was first delivered; null while it wasn't. */
  readonly fulfilledAt: Temporal.Instant | null;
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
              authored.map((reservation) => {
                const facts = {
                  reservationState: reservation.reservationState,
                  paymentState: reservation.paymentState,
                  purpose: reservation.reservationPurpose,
                  confirmationDeliveredAt: reservation.fulfilledAt,
                  earlyPerformanceRequested: hasRequestedEarlyPerformance(
                    evidence.filter(
                      (event) => event.workspaceReservationId === reservation.id
                    )
                  ),
                  // Whether the customer may withdraw doesn't depend on
                  // the amount, only the refund does.
                  paidAmount: { value: 0, exponent: 0, currency: "CZK" },
                  schedule: getReservationServiceSchedule(
                    reservation.reservationDetails,
                    reservation.reservedFrom,
                    reservation.reservedUntil
                  ),
                };
                return [
                  reservation.id,
                  {
                    eligible:
                      assessReservationWithdrawal(facts, now).withdrawable &&
                      !withdrawn.has(reservation.id),
                    periodEndsAt: getReservationWithdrawalPeriodEnd(
                      facts,
                      now
                    ).toString(),
                  },
                ] as const;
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
        WithdrawalRepository.Default.pipe(
          Layer.provide(WorkspaceDatabase.Default)
        )
      )
    )
  );
}
