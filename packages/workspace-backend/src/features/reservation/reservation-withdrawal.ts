import { getConsumerWithdrawalPeriodCutoff } from "@deskohub/workspace-domain/features/legal/early-performance";
import type { StoredWorkspaceReservationDetails } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import type { ReservationPurpose } from "@deskohub/workspace-domain/features/reservation/reservation-purpose";
import {
  getUnstartedServiceRefund,
  type WithdrawalAssessment,
  type WithdrawalRefundUnit,
} from "@deskohub/workspace-domain/features/withdrawal/withdrawal-assessment";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import { Match } from "effect";
import type { PaymentState, ReservationState } from "../../db/schema";

/**
 * When a booked reservation's service runs, in the units a withdrawal counts:
 * a cowork day or overnight stay is one day from its arrival date, an
 * office runs whole Prague days, and a meeting room runs booked hours or one
 * whole day.
 */
export type ReservationServiceSchedule =
  | { readonly kind: "cowork"; readonly date: Temporal.PlainDate }
  | {
      readonly kind: "meeting-room";
      /** The booked start, without any early setup. */
      readonly startsAt: Temporal.Instant;
      /** Booked hours, or one whole day. */
      readonly duration:
        | { readonly unit: "hour"; readonly amount: number }
        | { readonly unit: "day"; readonly amount: 1 };
    }
  | {
      readonly kind: "office";
      readonly startsOn: Temporal.PlainDate;
      readonly dayCount: number;
    }
  | {
      readonly kind: "table";
      readonly startsAt: Temporal.Instant;
    };

/** What a reservation's withdrawal standing depends on. */
export type ReservationWithdrawalFacts = {
  readonly reservationState: ReservationState;
  readonly paymentState: PaymentState;
  /** Absent on reservations made before checkout asked for the purpose. */
  readonly purpose: ReservationPurpose | null;
  /**
   * When the confirmation first reached the customer, which concludes the
   * contract; null while no delivery is recorded.
   */
  readonly confirmationDeliveredAt: Temporal.Instant | null;
  /** Whether the customer asked for the service within the withdrawal period. */
  readonly earlyPerformanceRequested: boolean;
  readonly paidAmount: Money;
  readonly schedule: ReservationServiceSchedule;
};

/**
 * When a reservation's withdrawal period ends, exclusive. It counts from the
 * first delivery of the confirmation. While none is recorded (unknown, late or
 * bounced) the period hasn't begun, so it ends no earlier than one starting
 * `now` would.
 */
export const getReservationWithdrawalPeriodEnd = (
  {
    confirmationDeliveredAt,
  }: Pick<ReservationWithdrawalFacts, "confirmationDeliveredAt">,
  now: Temporal.Instant
) => getConsumerWithdrawalPeriodCutoff(confirmationDeliveredAt ?? now);

/**
 * A reservation's withdrawal standing at `now`. A consumer may withdraw from a
 * paid, confirmed reservation until the withdrawal period ends. The refund is
 * the whole amount paid unless the customer asked for an early start: then a
 * started unit counts as supplied, the refund is the unstarted share, and a
 * reservation whose every unit started can't be withdrawn from. The terms
 * close a Team Table at its booked start either way.
 */
export const assessReservationWithdrawal = (
  facts: ReservationWithdrawalFacts,
  now: Temporal.Instant
): WithdrawalAssessment => {
  if (facts.reservationState !== "confirmed" || facts.paymentState !== "paid") {
    return { withdrawable: false, reason: "not_withdrawable" };
  }
  if (facts.purpose === "business") {
    return { withdrawable: false, reason: "business_purpose" };
  }
  const periodEndsAt = getReservationWithdrawalPeriodEnd(facts, now);
  if (Temporal.Instant.compare(now, periodEndsAt) >= 0) {
    return { withdrawable: false, reason: "period_ended" };
  }
  if (!facts.earlyPerformanceRequested && facts.schedule.kind !== "table") {
    return {
      withdrawable: true,
      refundAmount: facts.paidAmount,
      refundBasis: { kind: "full" },
      periodEndsAt,
    };
  }
  const { unit, starts } = getReservationServiceUnits(facts.schedule);
  const refund = getUnstartedServiceRefund({
    paidAmount: facts.paidAmount,
    unit,
    unstarted: starts.filter(
      (start) => Temporal.Instant.compare(start, now) > 0
    ).length,
    total: starts.length,
  });
  if (!refund) return { withdrawable: false, reason: "performance_started" };
  return { withdrawable: true, ...refund, periodEndsAt };
};

/** The start of each unit of a reservation's service, in order. */
const getReservationServiceUnits = (
  schedule: ReservationServiceSchedule
): {
  readonly unit: WithdrawalRefundUnit;
  readonly starts: readonly Temporal.Instant[];
} =>
  Match.value(schedule).pipe(
    Match.discriminatorsExhaustive("kind")({
      cowork: ({ date }) => ({
        unit: "day" as const,
        starts: [getWorkspaceDayStart(date)],
      }),
      "meeting-room": ({ startsAt, duration }) =>
        duration.unit === "hour"
          ? {
              unit: "hour" as const,
              starts: Array.from({ length: duration.amount }, (_, hour) =>
                startsAt.add({ hours: hour })
              ),
            }
          : { unit: "day" as const, starts: [startsAt] },
      table: ({ startsAt }) => ({
        unit: "hour" as const,
        starts: [startsAt],
      }),
      office: ({ startsOn, dayCount }) => ({
        unit: "day" as const,
        starts: Array.from({ length: dayCount }, (_, day) =>
          getWorkspaceDayStart(startsOn.add({ days: day }))
        ),
      }),
    })
  );

const getWorkspaceDayStart = (date: Temporal.PlainDate) =>
  date.toZonedDateTime(workspaceSiteConstants.location.timeZone).toInstant();

/**
 * The schedule of a booked reservation from its stored family details and its
 * booked span (`reservedFrom` without early setup, `reservedUntil` exclusive).
 * Rows stored before the product was recorded fall back to the span: a room
 * spanning consecutive Prague midnights is a whole day, otherwise its hours;
 * an office covers each Prague date of the span.
 */
export const getReservationServiceSchedule = (
  details: StoredWorkspaceReservationDetails,
  reservedFrom: Temporal.Instant,
  reservedUntil: Temporal.Instant
): ReservationServiceSchedule => {
  const startsOn = getWorkspaceDate(reservedFrom);
  return Match.value(details).pipe(
    Match.discriminatorsExhaustive("kind")({
      cowork: () => ({ kind: "cowork" as const, date: startsOn }),
      "meeting-room": ({ duration }) => ({
        kind: "meeting-room" as const,
        startsAt: reservedFrom,
        duration:
          duration ?? getBookedMeetingRoomDuration(reservedFrom, reservedUntil),
      }),
      table: () => ({ kind: "table" as const, startsAt: reservedFrom }),
      office: ({ dayCount }) => ({
        kind: "office" as const,
        startsOn,
        dayCount:
          dayCount ??
          getWorkspaceDate(reservedUntil.subtract({ nanoseconds: 1 }))
            .since(startsOn)
            .total({ unit: "days" }) + 1,
      }),
    })
  );
};

const getBookedMeetingRoomDuration = (
  reservedFrom: Temporal.Instant,
  reservedUntil: Temporal.Instant
) =>
  getWorkspaceDayStart(getWorkspaceDate(reservedFrom)).equals(reservedFrom) &&
  getWorkspaceDayStart(getWorkspaceDate(reservedFrom).add({ days: 1 })).equals(
    reservedUntil
  )
    ? ({ unit: "day", amount: 1 } as const)
    : ({
        unit: "hour",
        amount: Math.max(
          1,
          Math.ceil(reservedFrom.until(reservedUntil).total({ unit: "hours" }))
        ),
      } as const);

const getWorkspaceDate = (instant: Temporal.Instant) =>
  instant
    .toZonedDateTimeISO(workspaceSiteConstants.location.timeZone)
    .toPlainDate();
