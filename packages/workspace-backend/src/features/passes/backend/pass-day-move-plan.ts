import type {
  DotyposReservationId,
  DotyposTable,
  DotyposTableId,
} from "@deskohub/dotypos";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import { getCoworkReservationInterval } from "@deskohub/workspace-domain/features/reservation/cowork-reservation-time";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import type { PlainDate } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Result } from "effect";
import {
  getOccupancyWindow,
  getTableBookingOccupancyById,
  type OccupancyWindow,
  type TableBooking,
  toTableBookings,
} from "../../checkout/backend/reservation/workspace-table-occupancy";
import {
  decodeTableCandidates,
  getWorkspaceTableCandidatesByPredicate,
  hasCandidateCapacity,
  isWorkspaceCoworkTableCandidate,
  type WorkspaceTableCandidate,
} from "../../checkout/backend/reservation/workspace-table-selection";
import type { ReservationRecord } from "../../reservation/backend/reservation-record";
import { matchesUnlimitedPassDayHold } from "./match-unlimited-pass-day-hold";
import type { PendingPassDayCapacity } from "./pending-pass-day-capacity";

export type MovablePassDay = {
  readonly reservationId: WorkspaceReservationId;
  readonly passId: OrderId;
  readonly serviceDate: PlainDate;
  readonly sourceReservationId: DotyposReservationId;
  /** The seat Dotypos holds, which can still span earlier opening hours. */
  readonly booking: TableBooking;
  /** The hours the replacement seat would be booked for. */
  readonly serviceDay: OccupancyWindow;
};

export type PassDayMovePlan = {
  readonly source: MovablePassDay;
  readonly targetTableId: DotyposTableId;
};

export const findMovablePassDays = (
  reservations: readonly (Parameters<typeof matchesUnlimitedPassDayHold>[0] &
    ReservationRecord)[],
  claims: readonly PendingPassDayCapacity[],
  today: Temporal.PlainDate
): readonly MovablePassDay[] => {
  const providerById = new Map(
    reservations.map((record) => [record.id, record])
  );
  return claims.flatMap((claim) => {
    const { movableReservationId, providerReservationId, serviceDate } = claim;
    if (
      !movableReservationId ||
      !providerReservationId ||
      serviceDate <= today.toString()
    ) {
      return [];
    }
    const record = providerById.get(providerReservationId);
    const interval = getCoworkReservationInterval("open-space", serviceDate);
    if (
      record?.status !== "CONFIRMED" ||
      !matchesUnlimitedPassDayHold(record, {
        passId: claim.passId,
        customerId: claim.customerId,
        day: {
          serviceDate: Temporal.PlainDate.from(serviceDate),
          tableId: claim.tableId,
          interval,
        },
        generation: claim.holdGeneration,
      })
    ) {
      return [];
    }
    return toTableBookings([record]).map((booking) => ({
      reservationId: movableReservationId,
      passId: claim.passId,
      serviceDate,
      sourceReservationId: providerReservationId,
      booking,
      serviceDay: getOccupancyWindow(interval),
    }));
  });
};

/** Moving one day must make the blocked table usable for the ordinary booking. */
export const planPassDayMove = ({
  sources,
  bookings,
  tables,
  candidates,
  window,
  occupancy,
  seats,
  requireEmpty,
}: {
  readonly sources: readonly MovablePassDay[];
  readonly bookings: readonly TableBooking[];
  readonly tables: readonly DotyposTable[];
  readonly candidates: readonly WorkspaceTableCandidate[];
  readonly window: OccupancyWindow;
  readonly occupancy: ReadonlyMap<DotyposTableId, number>;
  readonly seats: number;
  readonly requireEmpty: boolean;
}): PassDayMovePlan | undefined => {
  if (
    sources.length === 0 ||
    hasCandidateCapacity(candidates, occupancy, seats, requireEmpty)
  )
    return;

  const destinations = getWorkspaceTableCandidatesByPredicate(tables, (tags) =>
    isWorkspaceCoworkTableCandidate(tags, { entryTier: "open-space" })
  );
  const sourceByTable = new Map(
    candidates.map((candidate) => [candidate.table.id, candidate])
  );
  for (const source of sources) {
    const { startsAt, endsAt, tableId } = source.booking;
    const candidate = sourceByTable.get(tableId);
    const held = bookings.findIndex(
      (booking) =>
        booking.tableId === tableId &&
        booking.startsAt === startsAt &&
        booking.endsAt === endsAt &&
        booking.seats === source.booking.seats &&
        !booking.exclusive
    );
    if (
      !candidate ||
      startsAt >= window.endsAt ||
      endsAt <= window.startsAt ||
      held < 0 ||
      !hasCandidateCapacity(
        [candidate],
        getTableBookingOccupancyById(bookings.toSpliced(held, 1), window),
        seats,
        requireEmpty
      )
    ) {
      continue;
    }
    const allDayOccupancy = getTableBookingOccupancyById(
      bookings,
      source.serviceDay
    );
    for (const target of destinations) {
      if (target.id === tableId) continue;
      const decoded = decodeTableCandidates([target]);
      if (
        Result.isSuccess(decoded) &&
        hasCandidateCapacity(decoded.success, allDayOccupancy)
      ) {
        return { source, targetTableId: target.id };
      }
    }
  }
};
