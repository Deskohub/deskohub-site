import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  formatReservationDisplayDate,
  formatReservationDisplayDateRange,
  formatReservationDisplayDateTimeRange,
} from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { Context, Effect, Layer, Match, Option, Schema } from "effect";
import { ContainerDotypos } from "../../../shared/container-dotypos";
import { LegalEvidenceEventRepository } from "../../checkout/backend/repositories/legal-evidence-event.repository";
import { PaymentAttemptRepository } from "../../checkout/backend/repositories/payment-attempt.repository";
import {
  type WithdrawableContract,
  type WithdrawableContractReader,
  WithdrawableContractUnavailableError,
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
 * Reads reservations as withdrawable contracts: cowork, meeting-room and
 * office bookings the signed-in customer authored and paid. The contract is
 * concluded when the customer submits payment, the instant checkout records
 * the accepted terms.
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
          const contractAt = getContractAt(evidence) ?? reservation.paidAt;
          if (
            paidAttempt?.state !== "paid" ||
            paidAttempt.workspaceReservationId !== reservation.id ||
            !contractAt
          ) {
            return Option.none();
          }
          const facts = {
            reservationState: reservation.reservationState,
            paymentState: reservation.paymentState,
            purpose: reservation.reservationPurpose,
            contractAt,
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

/** The legal document whose acceptance at payment submit concludes the contract. */
const termsDocumentKey = "terms-and-conditions";

/**
 * When the customer accepted the terms at payment submit, the contract
 * instant. A submission repeated after a change records evidence again; the
 * latest is the one the payment followed, and it gives the longer period.
 */
export const getContractAt = (
  evidence: readonly {
    readonly documentKey: string;
    readonly accepted: boolean;
    readonly acceptedAt: Temporal.Instant;
  }[]
) =>
  evidence
    .filter((event) => event.accepted && event.documentKey === termsDocumentKey)
    .map((event) => event.acceptedAt)
    .sort(Temporal.Instant.compare)
    .at(-1);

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
