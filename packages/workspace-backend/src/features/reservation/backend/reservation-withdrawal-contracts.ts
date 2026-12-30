import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import {
  type LegalEvidenceMap,
  paymentSubmitLegalEvidenceSource,
} from "@deskohub/workspace-domain/features/checkout/legal-evidence";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  formatReservationDisplayDate,
  formatReservationDisplayDateRange,
  formatReservationDisplayDateTimeRange,
} from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { and, isNull, sql } from "drizzle-orm";
import { Context, Effect, Layer, Match, Option, Schema } from "effect";
import { WorkspaceTransaction } from "../../../db/database.service";
import { workspaceReservations } from "../../../db/schema";
import { WorkspaceLocks } from "../../../db/workspace-locks";
import { ContainerDotypos } from "../../../shared/container-dotypos";
import {
  type CustomerLegalEvidenceEventRecord,
  LegalEvidenceEventRepository,
} from "../../checkout/backend/repositories/legal-evidence-event.repository";
import { PaymentAttemptRepository } from "../../checkout/backend/repositories/payment-attempt.repository";
import {
  type ContractWithdrawalRecorder,
  type WithdrawableContract,
  type WithdrawableContractReader,
  WithdrawableContractUnavailableError,
  WithdrawalContractChangedError,
} from "../../withdrawal/withdrawable-contract";
import { getReservationProductTitle } from "../reservation-product-title";
import {
  assessReservationWithdrawal,
  getReservationServiceSchedule,
} from "../reservation-withdrawal";
import {
  type ReservationBookingDetail,
  ReservationBookingDetails,
} from "./reservation-booking-details";
import { WorkspaceReservationRepository } from "./workspace-reservation.repository";

const kind = "reservation" as const;

/**
 * Locks a standalone reservation inside the withdrawal recording transaction
 * before checking the ledger, then verifies the booking is still confirmed and
 * paid by the withdrawing author and holds the invitee-notice lock until commit.
 */
export const prepareReservationWithdrawal = (
  contractId: string
): ContractWithdrawalRecorder =>
  Effect.fnUntraced(function* (commitment) {
    const { db } = yield* WorkspaceTransaction;
    // The operator claim takes the same row lock before reading
    // the ledger. No network work runs while this lock is held.
    const [reservation] = yield* db
      .select({
        id: workspaceReservations.id,
        state: workspaceReservations.reservationState,
        payment: workspaceReservations.paymentState,
        author: workspaceReservations.authorAccountId,
      })
      .from(workspaceReservations)
      .where(
        and(
          sql`${workspaceReservations.id} = ${contractId}`,
          isNull(workspaceReservations.passId)
        )
      )
      .for("update");
    return Effect.gen(function* () {
      if (
        reservation?.state !== "confirmed" ||
        reservation.payment !== "paid" ||
        reservation.author !== commitment.accountId
      ) {
        return yield* new WithdrawalContractChangedError();
      }
      // An explicit invitation resend holds this lock from its
      // withdrawal check through delivery. Hold it until commit.
      yield* WorkspaceLocks.reservationInviteeNotices(reservation.id);
      return commitment.periodEndsAt;
    });
  });

/**
 * Reads reservations as withdrawable contracts: cowork, meeting-room and
 * office bookings the signed-in customer authored and paid. The terms conclude
 * the contract when the confirmation is delivered, which `fulfilledAt` records.
 */
export class ReservationWithdrawalContracts extends Context.Service<
  ReservationWithdrawalContracts,
  WithdrawableContractReader
>()("@deskohub/workspace-backend/reservation/ReservationWithdrawalContracts") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const reservations = yield* WorkspaceReservationRepository;
      const bookingDetails = yield* ReservationBookingDetails;
      const legalEvidence = yield* LegalEvidenceEventRepository;
      const paymentAttempts = yield* PaymentAttemptRepository;

      const unavailable = (cause: unknown) =>
        new WithdrawableContractUnavailableError({
          kind,
          message: "The reservation could not be read for a withdrawal.",
          cause,
        });

      return {
        kind,
        find: Effect.fn("ReservationWithdrawalContracts.find")(function* (
          input
        ) {
          const id = Schema.decodeUnknownOption(workspaceReservationIdSchema)(
            input.contractId
          );
          if (Option.isNone(id)) return Option.none();
          const reservation = yield* reservations.findById(id.value);
          if (
            !reservation ||
            reservation.passId !== null ||
            reservation.authorAccountId !== input.accountId
          ) {
            return Option.none();
          }
          const details = yield* bookingDetails.read(reservation);
          const evidence = yield* legalEvidence.listForReservations({
            workspaceReservationIds: [reservation.id],
            limit: maxLegalEvidencePerReservation,
          });
          const paidAttempt = reservation.activePaymentAttemptId
            ? yield* paymentAttempts.findById(
                reservation.activePaymentAttemptId
              )
            : null;
          if (
            paidAttempt?.state !== "paid" ||
            paidAttempt.workspaceReservationId !== reservation.id
          ) {
            return Option.none();
          }
          const facts = {
            reservationState: reservation.reservationState,
            paymentState: reservation.paymentState,
            purpose: reservation.reservationPurpose,
            confirmationDeliveredAt: reservation.fulfilledAt,
            earlyPerformanceRequested: hasRequestedEarlyPerformance(evidence),
            paidAmount: paidAttempt.amount,
            schedule: getReservationServiceSchedule(
              reservation.reservationDetails,
              details.reservedFrom,
              details.reservedUntil
            ),
          };
          return Option.some<WithdrawableContract>({
            ref: { kind, id: reservation.id },
            label: getReservationContractLabel(details, input.locale),
            paidAmount: paidAttempt.amount,
            assess: (now) => assessReservationWithdrawal(facts, now),
            prepareWithdrawal: prepareReservationWithdrawal(reservation.id),
          });
        }, Effect.mapError(unavailable)),
      } satisfies WithdrawableContractReader;
    })
  );

  /** The reader over the host's database and Dotypos client. */
  static ForProvidedDotypos = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        ReservationBookingDetails.Default,
        LegalEvidenceEventRepository.Default,
        PaymentAttemptRepository.Default
      ).pipe(Layer.provideMerge(WorkspaceReservationRepository.Default))
    )
  );

  static Live = this.ForProvidedDotypos.pipe(Layer.provide(ContainerDotypos));
}

/** Legal evidence a reservation's checkout records: well under this many events. */
export const maxLegalEvidencePerReservation = 50;

/**
 * The accepted terms as evidence stores them. Evidence keys differ from the
 * documents' page paths, so the type admits only a stored key.
 */
const termsDocumentKey: LegalEvidenceMap[string]["documentKey"] =
  "termsAndConditions";

/**
 * Whether the customer asked, with the terms they accepted last at payment
 * submit, for the service within the withdrawal period. No record, or one from
 * before acknowledgements were stored, proves no request.
 */
export const hasRequestedEarlyPerformance = (
  evidence: readonly Pick<
    CustomerLegalEvidenceEventRecord,
    | "documentKey"
    | "source"
    | "accepted"
    | "acceptedAt"
    | "earlyPerformanceConsent"
  >[]
) =>
  evidence
    .filter(
      (event) =>
        event.accepted &&
        event.documentKey === termsDocumentKey &&
        event.source === paymentSubmitLegalEvidenceSource
    )
    .toSorted((left, right) =>
      Temporal.Instant.compare(left.acceptedAt, right.acceptedAt)
    )
    .at(-1)?.earlyPerformanceConsent === true;

/** Names the reservation for the statement: product, then when it runs. */
export const getReservationContractLabel = (
  details: Pick<
    ReservationBookingDetail,
    "reservationDetails" | "reservedFrom" | "reservedUntil"
  >,
  locale: SupportedLocale
) => {
  const when = Match.value(details.reservationDetails).pipe(
    Match.discriminatorsExhaustive("kind")({
      cowork: () => formatReservationDisplayDate(details.reservedFrom, locale),
      "meeting-room": () =>
        formatReservationDisplayDateTimeRange(
          details.reservedFrom,
          details.reservedUntil,
          locale
        ),
      table: () =>
        formatReservationDisplayDateTimeRange(
          details.reservedFrom,
          details.reservedUntil,
          locale
        ),
      office: () =>
        formatReservationDisplayDateRange(
          details.reservedFrom,
          details.reservedUntil,
          locale
        ),
    })
  );
  return `${getReservationProductTitle(details.reservationDetails, locale)} · ${when}`;
};
