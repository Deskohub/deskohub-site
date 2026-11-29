import {
  type CreateDotyposReservationInput,
  type DotyposCustomerId,
  type DotyposReservationStatus,
  DotyposService,
  type DotyposTableId,
  type DotyposWriteFailure,
  type Reservation,
} from "@deskohub/dotypos";
import type { CheckoutDetails } from "@deskohub/workspace-domain/features/checkout/schemas/checkout-details";
import { getMeetingRoomSetupStart } from "@deskohub/workspace-domain/features/reservation/meeting-room-early-setup";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  getReservationDate,
  getReservationDateBounds,
  type ReservationInterval,
} from "@deskohub/workspace-domain/features/reservation/reservation-interval";
import type { ReservationIntervalValidationError } from "@deskohub/workspace-domain/features/reservation/reservation-interval-domain";
import {
  formatMoney,
  moneyWithValue,
} from "@deskohub/workspace-domain/shared/money/money";
import { staffLocale } from "@deskohub/workspace-domain/shared/staff-locale";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import {
  getPlainDatesBetween,
  temporalInstantToDate,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Effect, Match } from "effect";
import { WorkspaceLockSections } from "../../../../db/workspace-locks";
import { formatPaymentOrderLine } from "./order-reservation-note";
import {
  getWorkspaceMeetingRoomDurationLabel,
  getWorkspaceMeetingRoomProductTitle,
  getWorkspaceOfficeProductTitle,
  getWorkspaceProductMonitorTitle,
  getWorkspaceProductTierTitle,
  getWorkspaceTableProductTitle,
} from "./staff-product-labels";
import {
  getWorkspaceReservationInterval,
  getWorkspaceReservationSeats,
  type TableAssignmentUnavailableError,
  type TableAssignmentUnconfigured,
  type WorkspaceTableAssignmentReservation,
  WorkspaceTableAssignmentService,
} from "./workspace-table-assignment.service";
import type { InvalidDotyposTableSeats } from "./workspace-table-selection";

/**
 * A Dotypos reservation for log annotations: its id and status. Scoped
 * annotations reach every later row, query rows included, so never annotate
 * the record.
 */
export const dotyposReservationLogFields = (reservation: Reservation) => ({
  dotyposReservationId: reservation.id,
  dotyposReservationStatus: reservation.status,
});

/** Serializes work that could claim overlapping booking capacity. */
export const withWorkspaceReservationCapacity = <A, E, R>(
  interval: ReservationInterval,
  effect: Effect.Effect<A, E, R>
) => {
  const { first, last } = getReservationDateBounds(interval);
  return WorkspaceLockSections.reservationCapacity(
    getPlainDatesBetween(first, last)
  )(effect);
};

export interface CreateWorkspaceDotyposReservationInput {
  readonly paymentOrderId: WorkspaceReservationId;
  readonly dotyposCustomerId: DotyposCustomerId;
  readonly checkoutDetails: CheckoutDetails;
  readonly reservation: WorkspaceTableAssignmentReservation;
  readonly status: DotyposReservationStatus;
  readonly allowPassDayMove?: true;
  readonly assignedTeamTableId?: DotyposTableId;
}

export const createWorkspaceDotyposReservation: (
  input: CreateWorkspaceDotyposReservationInput
) => Effect.Effect<
  Reservation,
  | DotyposWriteFailure
  | EffectDrizzleQueryError
  | InvalidDotyposTableSeats
  | ReservationIntervalValidationError
  | TableAssignmentUnavailableError
  | TableAssignmentUnconfigured,
  DotyposService | WorkspaceTableAssignmentService
> = Effect.fn("createWorkspaceDotyposReservation")(
  function* (input) {
    yield* Effect.logInfo(
      "Workspace Dotypos reservation creation input received"
    );

    const dotypos = yield* DotyposService;
    const tableAssignments = yield* WorkspaceTableAssignmentService;
    const { startsAt, endsAt } = yield* getWorkspaceReservationInterval(
      input.reservation
    );
    const tableId =
      input.reservation.kind === "table" && input.assignedTeamTableId
        ? input.assignedTeamTableId
        : yield* input.allowPassDayMove
            ? tableAssignments.assignTableId(input.reservation, {
                allowPassDayMove: true,
              })
            : tableAssignments.assignTableId(input.reservation);
    const seats = getWorkspaceReservationSeats(input.reservation);

    const reservationInput: CreateDotyposReservationInput = {
      customerId: input.dotyposCustomerId,
      startDate: temporalInstantToDate(Temporal.Instant.from(startsAt)),
      endDate: temporalInstantToDate(Temporal.Instant.from(endsAt)),
      seats,
      tableId,
      status: input.status,
      note: formatWorkspaceReservationNote(input),
      ...(input.reservation.kind === "table" && { singleAttempt: true }),
    };
    // Not the input itself: its note holds checkout details.
    yield* Effect.annotateLogsScoped({
      dotyposCustomerId: reservationInput.customerId,
      tableId: reservationInput.tableId,
      seats: reservationInput.seats,
      startsAt,
      endsAt,
    });
    yield* Effect.logInfo("Workspace Dotypos reservation input built");

    yield* Effect.logInfo("Workspace Dotypos reservation creation started");
    const reservation = yield* dotypos.createReservation(reservationInput);
    yield* Effect.annotateLogsScoped(dotyposReservationLogFields(reservation));
    yield* Effect.logInfo("Workspace Dotypos reservation creation completed");

    return reservation;
  },
  (effect, input) =>
    effect.pipe(
      Effect.scoped,
      Effect.tapError((cause) =>
        Effect.logError("Workspace Dotypos reservation creation failed", {
          cause,
        })
      ),
      Effect.annotateLogs({
        paymentOrderId: input.paymentOrderId,
        locale: input.checkoutDetails.locale,
        reservationKind: input.reservation.kind,
        ...getReservationLogAnnotations(input.reservation),
        reservationStatus: input.status,
      })
    )
);

/**
 * The note staff read on the Dotypos reservation. It is written in the staff
 * locale whatever the checkout locale; the checkout locale stays on the
 * reservation's checkout details.
 */
export const formatWorkspaceReservationNote = (
  input: Pick<
    CreateWorkspaceDotyposReservationInput,
    "checkoutDetails" | "paymentOrderId" | "reservation"
  >
) => {
  const { checkoutDetails, reservation } = input;
  const { productLabel, reservationRows } = Match.value(reservation).pipe(
    Match.discriminatorsExhaustive("kind")({
      cowork: (coworkReservation) => ({
        productLabel: getWorkspaceProductTierTitle(coworkReservation.entryTier),
        reservationRows: [
          `Datum: ${coworkReservation.date}`,
          `Káva: ${coworkReservation.coffee ? "ano" : "ne"}`,
          coworkReservation.monitorOption
            ? `Monitor: ${getWorkspaceProductMonitorTitle(
                coworkReservation.monitorOption
              )}`
            : null,
        ],
      }),
      "meeting-room": (meetingRoomReservation) => ({
        productLabel: getWorkspaceMeetingRoomProductTitle(),
        reservationRows: [
          `Datum: ${getReservationDate({
            interval: meetingRoomReservation,
            timeZone: workspaceSiteConstants.location.timeZone,
          })}`,
          `Čas: ${meetingRoomReservation.startsAt}-${meetingRoomReservation.endsAt}`,
          `Délka: ${getWorkspaceMeetingRoomDurationLabel(
            meetingRoomReservation.duration
          )}`,
          meetingRoomReservation.earlySetup === true
            ? `Příprava od: ${getMeetingRoomSetupStart(
                Temporal.Instant.from(meetingRoomReservation.startsAt)
              )
                .toZonedDateTimeISO(workspaceSiteConstants.location.timeZone)
                .toPlainTime()
                .toString({ smallestUnit: "minute" })}`
            : null,
        ],
      }),
      office: (officeReservation) => ({
        productLabel: getWorkspaceOfficeProductTitle(),
        reservationRows: [
          `Termín: ${officeReservation.startsOn}-${officeReservation.endsOn}`,
          `Počet míst: ${officeReservation.seats}`,
        ],
      }),
      table: ({ startsAt, endsAt, seats }) => ({
        productLabel: getWorkspaceTableProductTitle(),
        reservationRows: [`Čas: ${startsAt}-${endsAt}`, `Počet míst: ${seats}`],
      }),
    })
  );
  const lines = [
    "Rezervace z Deskohub Workspace po zaplacení",
    formatPaymentOrderLine(input.paymentOrderId),
    `Produkt: ${productLabel}`,
    ...reservationRows,
    `Cena: ${formatMoney(checkoutDetails.payment.expectedPrice, staffLocale)}`,
    ...checkoutDetails.payment.discounts.map(
      ({ amount, discount }) =>
        `Sleva: ${discount.staffLabel ?? discount.label} (${formatMoney(
          moneyWithValue(-amount.value, amount),
          staffLocale
        )})`
    ),
  ];

  return lines.filter((line) => line !== null).join("\n");
};

const getReservationLogAnnotations = (
  reservation: WorkspaceTableAssignmentReservation
) =>
  Match.value(reservation).pipe(
    Match.discriminatorsExhaustive("kind")({
      cowork: ({ date, entryTier, stay }) => ({
        entryTier,
        date,
        ...(stay && { stay }),
      }),
      "meeting-room": (meetingRoomReservation) => ({
        date: getReservationDate({
          interval: meetingRoomReservation,
          timeZone: workspaceSiteConstants.location.timeZone,
        }),
      }),
      office: (officeReservation) => ({
        startsOn: officeReservation.startsOn,
        endsOn: officeReservation.endsOn,
        seats: officeReservation.seats,
      }),
      table: ({ startsAt, endsAt, seats }) => ({ startsAt, endsAt, seats }),
    })
  );
