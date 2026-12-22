import type {
  DotyposReservation,
  DotyposReservationId,
} from "@deskohub/dotypos";
import type { ReservationRecord } from "@deskohub/workspace-backend/features/reservation/backend/reservation-record";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import { readPassDayMarkers } from "@deskohub/workspace-domain/features/passes/pass-day-marker";
import { getCoworkReservationInterval } from "@deskohub/workspace-domain/features/reservation/cowork-reservation-time";
import { Effect, Array as EffectArray } from "effect";
import {
  getOccupancyWindow,
  type TableBooking,
  toTableBookings,
  workspaceBookingSeatCount,
} from "../../checkout/backend/reservation/workspace-table-occupancy";
import {
  getUnobservedOpenSpaceMoveBookings,
  isTeamTableCapacityClaim,
  type LocalTableCapacityClaim,
} from "../../reservation/backend/open-space-move-capacity";
import {
  isAttachedPassDayBooking,
  matchesUnlimitedPassDayHold,
} from "./match-unlimited-pass-day-hold";
import type {
  recordAmbiguousPassDayHolds,
  UnboundPassDayHold,
} from "./pass-day-hold-ownership";
import type { PendingPassDayCapacity } from "./pending-pass-day-capacity";

type CapacityReservation = ReservationRecord &
  Pick<DotyposReservation, "_customerId" | "note">;

/**
 * Dotypos says where an attached booking sits. A local claim only stands in
 * for a booking that isn't attached yet. Read the claims before the records: an
 * attached booking missing from the records counts as moved away by staff.
 */
export const getCapacityInventory = (
  records: readonly CapacityReservation[],
  claims: {
    readonly passDayIntents: readonly PendingPassDayCapacity[];
    readonly localTableClaims: readonly LocalTableCapacityClaim[];
    /** Which of the records are attached Team Tables. */
    readonly teamTableReservationIds: ReadonlySet<DotyposReservationId>;
  },
  supersedeOrderId?: OrderId
) => {
  const passDays = getPassDayCapacityInventory(
    records,
    claims.passDayIntents,
    supersedeOrderId
  );
  return {
    records: passDays.records,
    exclusiveBookings: [
      ...claims.localTableClaims.filter(isTeamTableCapacityClaim),
      ...toTableBookings(
        records.filter(({ id }) => claims.teamTableReservationIds.has(id))
      ).map((booking) => ({ ...booking, exclusive: true as const })),
    ],
    unobservedBookings: [
      ...passDays.unobservedBookings,
      ...getUnobservedOpenSpaceMoveBookings(
        claims.localTableClaims.filter(
          (claim) => !isTeamTableCapacityClaim(claim)
        ),
        records
      ),
    ],
  };
};

export const getBookingsWithCapacityClaims = (
  ...input: Parameters<typeof getCapacityInventory>
): readonly TableBooking[] => {
  const { records, unobservedBookings, exclusiveBookings } =
    getCapacityInventory(...input);
  return [
    ...toTableBookings(records),
    ...unobservedBookings,
    ...exclusiveBookings,
  ];
};

const providerHold = ({
  passId,
  serviceDate,
  tableId,
  customerId,
  tier,
  holdGeneration,
}: PendingPassDayCapacity) => ({
  passId,
  customerId,
  generation: holdGeneration,
  day: {
    serviceDate: Temporal.PlainDate.from(serviceDate),
    tableId,
    interval: getCoworkReservationInterval(
      tier === "open-space" ? tier : "reserved-desk",
      serviceDate
    ),
  },
});

const matchingProviderHolds = (
  reservations: readonly CapacityReservation[],
  intent: PendingPassDayCapacity,
  hold: ReturnType<typeof providerHold>
) =>
  EffectArray.dedupeWith(
    reservations.filter(
      (record) =>
        (record.status === "NEW" || record.status === "CONFIRMED") &&
        (intent.providerReservationId === null
          ? matchesUnlimitedPassDayHold(record, hold)
          : isAttachedPassDayBooking(record, {
              reservationId: intent.providerReservationId,
              customerId: intent.customerId,
            }))
    ),
    (left, right) => left.id === right.id
  );

/**
 * Reads the bookings and which of them are attached pass days and Team Tables.
 * Preserves an observed ambiguity even if a sibling lookup fails.
 */
export const observeCapacityInventory = <
  Reservation extends CapacityReservation,
  E,
  R,
  TeamTableError,
>(
  repository: {
    readonly selectTeamTableDotyposReservationIds: (
      ids: readonly DotyposReservationId[]
    ) => Effect.Effect<readonly DotyposReservationId[], TeamTableError>;
    readonly recordAmbiguousPassDayHolds: (
      holds: readonly UnboundPassDayHold[]
    ) => ReturnType<typeof recordAmbiguousPassDayHolds>;
  },
  readReservations: Effect.Effect<readonly Reservation[], E, R>,
  intents: readonly PendingPassDayCapacity[]
) =>
  Effect.uninterruptibleMask(
    Effect.fnUntraced(function* (restore) {
      const reservations = yield* restore(readReservations);
      const ambiguous: UnboundPassDayHold[] = [];
      const passDayIntents = intents.map((intent) => {
        const { passId, serviceDate, holdGeneration, holdRequestedAt } = intent;
        if (
          intent.moveClaim ||
          !holdRequestedAt ||
          intent.providerReservationId ||
          intent.holdAmbiguous ||
          matchingProviderHolds(reservations, intent, providerHold(intent))
            .length < 2
        ) {
          return intent;
        }
        ambiguous.push({
          passId,
          serviceDate,
          holdGeneration,
          holdRequestedAt,
        });
        return { ...intent, holdAmbiguous: true };
      });
      if (ambiguous.length > 0) {
        yield* repository.recordAmbiguousPassDayHolds(ambiguous);
      }
      const teamTableReservationIds = new Set(
        reservations.length > 0
          ? yield* restore(
              repository.selectTeamTableDotyposReservationIds(
                reservations.map(({ id }) => id)
              )
            )
          : []
      );
      return { reservations, passDayIntents, teamTableReservationIds };
    })
  );

/** A creating pass day already holds capacity, even before Dotypos lists it. */
const getPassDayCapacityInventory = (
  reservations: readonly CapacityReservation[],
  intents: readonly PendingPassDayCapacity[],
  supersedeOrderId?: OrderId
) => {
  const attachedIds = new Set(
    intents.map(({ providerReservationId }) => providerReservationId)
  );
  const passDayIds = new Set(
    reservations.flatMap((record) =>
      record.unlimitedPassDay ||
      attachedIds.has(record.id) ||
      readPassDayMarkers(record.note).length > 0
        ? [record.id]
        : []
    )
  );
  const countedPassDayIds = new Set<CapacityReservation["id"]>();
  // Match local claims against the same provider records counted in occupancy.
  const activeReservations = reservations.filter((record) => {
    if (record.status !== "NEW" && record.status !== "CONFIRMED") return false;
    if (!passDayIds.has(record.id)) return true;
    if (countedPassDayIds.has(record.id)) return false;
    countedPassDayIds.add(record.id);
    return true;
  });
  const claims = intents.map((intent) => {
    const hold = providerHold(intent);
    const requested =
      intent.holdRequestedAt !== null || intent.providerReservationId !== null;
    const matches =
      !intent.holdAmbiguous && requested
        ? matchingProviderHolds(activeReservations, intent, hold)
        : [];
    // Staff cancelled an attached day or moved it out of this window. A move
    // keeps its seat until it settles.
    const left =
      !intent.moveClaim &&
      intent.providerReservationId !== null &&
      !activeReservations.some(({ id }) => id === intent.providerReservationId);
    return {
      passId: intent.passId,
      left,
      canSupersede:
        !intent.moveClaim &&
        !intent.holdAmbiguous &&
        (!requested || intent.providerReservationId !== null),
      visible: matches.length === 1 ? matches[0] : undefined,
      booking: {
        ...getOccupancyWindow(hold.day.interval),
        tableId: intent.tableId,
        seats: workspaceBookingSeatCount,
      },
    };
  });
  const excluded = new Set(
    claims.flatMap((claim) =>
      claim.passId === supersedeOrderId && claim.canSupersede && claim.visible
        ? [claim.visible.id]
        : []
    )
  );
  const localBookings = claims.flatMap((claim) =>
    claim.visible ||
    claim.left ||
    (claim.passId === supersedeOrderId && claim.canSupersede)
      ? []
      : [claim.booking]
  );
  return {
    records: activeReservations.filter((record) => !excluded.has(record.id)),
    unobservedBookings: localBookings,
  };
};

export const getBookingsWithPassDayIntents = (
  ...input: Parameters<typeof getPassDayCapacityInventory>
): readonly TableBooking[] => {
  const { records, unobservedBookings } = getPassDayCapacityInventory(...input);
  return [...toTableBookings(records), ...unobservedBookings];
};
